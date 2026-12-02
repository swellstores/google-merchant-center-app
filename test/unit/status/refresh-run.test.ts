import { beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConnection } from '../../../functions/lib/connection/store';
import type { ServiceAccountKey } from '../../../functions/lib/google/jwt';
import { accountReasons } from '../../../functions/lib/status/account';
import { newOrphanScanJob } from '../../../functions/lib/status/orphans';
import { pendingStatus, type GoogleProductStatus } from '../../../functions/lib/status/product-status';
import { newStatusRefreshJob, STATUS_PAGE, summaryOf } from '../../../functions/lib/status/refresh';
import { failStatusRefresh, REFRESH_STEP_MS, refreshStep, startStatusRefresh } from '../../../functions/lib/status/refresh-run';
import { MAX_FAILURES } from '../../../functions/lib/workflow';
import { APP_ID, NOW, slowServices, testContext } from '../../helpers/context';
import { createFakeGoogle, type FakeGoogleOptions } from '../../helpers/fake-google';
import { createFakeSwell } from '../../helpers/fake-swell';
import { makeServiceAccountKey } from '../../helpers/keys';
import { loadAlarm, loadState, saveState } from '../../helpers/store';

let key: ServiceAccountKey;
beforeAll(async () => {
  ({ key } = await makeServiceAccountKey());
});

const at = (ms: number) => new Date(ms).toISOString();
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const DS = 'accounts/123/dataSources/1';
const RUN = 'run-1';
const MUG = { id: 'p1', name: 'Mug', slug: 'mug', active: true, price: 12 };
const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...MUG, id: `p${String(i).padStart(3, '0')}`, slug: `p${i}` }));
const pending = pendingStatus();

const approved: GoogleProductStatus = {
  destinationStatuses: [{ reportingContext: 'SHOPPING_ADS', approvedCountries: ['US'] }],
  googleExpirationDate: at(NOW + 30 * DAY),
};
const disapproved = (code: string): GoogleProductStatus => ({
  destinationStatuses: [{ reportingContext: 'SHOPPING_ADS', disapprovedCountries: ['US'] }],
  itemLevelIssues: [{ code, severity: 'DISAPPROVED', description: `${code} text`, applicableCountries: ['US'] }],
  googleExpirationDate: at(NOW + 30 * DAY),
});
const PROGRAMS = {
  programs: [{ name: 'accounts/123/programs/free-listings', state: 'ENABLED', unmetRequirements: [{ title: 'HAS_RETURN_POLICY', affectedRegionCodes: ['US'] }] }],
};
const ACCOUNT_ISSUES = { accountIssues: [] };
const STORED_CHECK = {
  reasons: [{ source: 'requirement', program: 'free-listings', code: 'HAS_WEBSITE', title: 'No website URL', action: null, documentation: null, countries: ['US'] }],
  date_checked: at(NOW - DAY),
};

/** A connected store whose products went to Google an hour ago and wait for their status; its refresh belongs to `RUN`. */
async function listed(products: Record<string, any>[] = [MUG], googleOptions: FakeGoogleOptions = {}, connection: Record<string, any> = {}) {
  const sent = products.map((p): Record<string, any> => ({
    ...p,
    $app: {
      [APP_ID]: {
        sync_state: 'sent',
        input_ids: [`en~US~${p.id}`],
        date_synced: at(NOW - HOUR),
        status: pending.status,
        status_label: pending.label,
        status_hash: pending.hash,
        status_issues: pending.issues,
      },
    },
  }));
  const google = createFakeGoogle(googleOptions);
  const fake = createFakeSwell({
    products: sent,
    connection: {
      status: 'connected',
      merchant_id: '123',
      client_email: key.client_email,
      private_key: key.private_key,
      access_token: 'cached',
      access_token_expires: at(NOW + HOUR),
      ...connection,
    },
    markets: [{ country: 'US', language: 'en', currency: 'USD', link_template: 'https://shop.example.com/products/{slug}', data_source: DS }],
  });
  for (const p of sent) google.inputs.set(`${DS}|en~US~${p.id}`, { offerId: p.id, contentLanguage: 'en', feedLabel: 'US' });
  const ctx = testContext(fake.swell, google.fetch);
  const state = await loadState(fake.swell);
  // A scan that finished a minute ago is not due: the refresh runs alone unless a test starts one.
  await saveState(fake.swell, state.id, {
    status_refresh: { $set: newStatusRefreshJob(NOW - MINUTE, RUN) },
    orphan_scan: { $set: { ...newOrphanScanJob(NOW - 2 * MINUTE), status: 'done', date_finished: at(NOW - MINUTE) } },
  });
  return { google, ...fake, ctx, stateId: state.id };
}

const accountReads = (google: ReturnType<typeof createFakeGoogle>) =>
  google.requests.flatMap((r) => r.path.split('?')[0].match(/\/accounts\/\d+\/(programs|issues)$/)?.[1] ?? []).sort();

describe('startStatusRefresh', () => {
  it('takes a new refresh for its run, and an orphan scan when one is due', async () => {
    const { ctx, swell, stateId } = await listed();
    await saveState(swell, stateId, { orphan_scan: null });
    expect(await startStatusRefresh(ctx, 'run-2')).toMatchObject({ status: 'running', run_id: 'run-2', checked: 0 });
    const state = await loadState(swell);
    expect(state.status_refresh).toEqual(newStatusRefreshJob(NOW, 'run-2'));
    expect(state.orphan_scan).toMatchObject({ status: 'running', date_started: at(NOW) });
  });

  it('leaves an orphan scan that is not due', async () => {
    const { ctx, swell } = await listed();
    await startStatusRefresh(ctx, 'run-2');
    expect((await loadState(swell)).orphan_scan).toMatchObject({ status: 'done' });
  });

  it('is refused on a store that is not connected', async () => {
    const { ctx } = await listed([MUG], {}, { status: 'disconnected' });
    await expect(startStatusRefresh(ctx, 'run-2')).rejects.toMatchObject({ code: 'not_connected', status: 409 });
  });
});

describe('refreshStep', () => {
  it('checks every product, then lands the summary and the account’s reasons', async () => {
    const products = [MUG, { ...MUG, id: 'p2', slug: 'p2' }];
    const { ctx, swell, google } = await listed(products, {
      statuses: { 'en~US~p1': approved, 'en~US~p2': disapproved('image_too_small') },
      programs: { status: 200, body: PROGRAMS },
      accountIssues: { status: 200, body: ACCOUNT_ISSUES },
    });
    expect(await refreshStep(ctx, RUN, 0)).toEqual({ next: 'done' });
    const state = await loadState(swell);
    expect(state.status_refresh).toMatchObject({ status: 'done', checked: 2, run_id: RUN, date_finished: at(NOW), date_progress: at(NOW) });
    expect(state.summary).toEqual(summaryOf(state.status_refresh!));
    expect(state.summary).toMatchObject({ counters: { approved: 1, disapproved: 1 }, top_issues: [expect.objectContaining({ code: 'image_too_small' })] });
    expect(accountReads(google)).toEqual(['issues', 'programs']);
    expect(state.account_check).toEqual({ reasons: accountReasons(PROGRAMS, ACCOUNT_ISSUES, ['US']), date_checked: at(NOW) });
    expect(swell.get).not.toHaveBeenCalledWith('/products/p2', expect.anything());
  });

  it('a refresh still running reads no account and asks for another step', async () => {
    const store = await listed(many(20 * STATUS_PAGE));
    const slow = slowServices(store.swell, store.google.fetch, { swellMs: 1300, googleMs: 1500 });
    const ctx = { ...testContext(slow.swell, slow.fetch, slow.now), now: slow.now };
    const outcome = await refreshStep(ctx, RUN, 0);
    expect(outcome).toEqual({ next: 'more' });
    expect(accountReads(store.google)).toEqual([]);
    expect(slow.now() - NOW).toBeLessThanOrEqual(REFRESH_STEP_MS);
    const state = await loadState(store.swell);
    expect(state.status_refresh).toMatchObject({ status: 'running' });
    expect(state.status_refresh!.checked % STATUS_PAGE).toBe(0);
    expect(state.status_refresh!.checked).toBeGreaterThan(STATUS_PAGE);
    expect(state.account_check ?? null).toBeNull();
  });

  it('a failed account read keeps the stored reasons', async () => {
    const refused = { status: 401, body: { error: { code: 401, message: 'Request had invalid authentication credentials.' } } };
    const { ctx, swell, stateId } = await listed([MUG], { programs: refused });
    await saveState(swell, stateId, { account_check: { $set: STORED_CHECK } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await refreshStep(ctx, RUN, 0)).toEqual({ next: 'done' });
    expect(warn.mock.calls).toEqual([['Account check failed: Request had invalid authentication credentials. (auth)']]);
    warn.mockRestore();
    const state = await loadState(swell);
    expect(state.account_check).toEqual(STORED_CHECK);
    expect(state.summary).toMatchObject({ date_refreshed: at(NOW) });
    expect(await loadConnection(swell)).toMatchObject({ status: 'connected' });
  });

  it('scans for offers left in Google after the refresh, queues them and arms the courier', async () => {
    const stray = { dataSource: DS, offerId: 'gone', contentLanguage: 'en', feedLabel: 'US' };
    const { ctx, swell, collections, stateId } = await listed([MUG], { strays: [stray] });
    await saveState(swell, stateId, { orphan_scan: { $set: newOrphanScanJob(NOW - MINUTE) } });
    expect(await refreshStep(ctx, RUN, 0)).toEqual({ next: 'done' });
    expect((await loadState(swell)).orphan_scan).toMatchObject({ status: 'done', found: 1 });
    expect(collections['/queue-items']).toEqual([expect.objectContaining({ product_id: 'gone', kind: 'delete', input_ids: ['en~US~gone'] })]);
    expect((await loadAlarm(swell)).wake_at).toBe(at(NOW + 15_000));
  });

  it('stops without asking Google when another run owns the refresh', async () => {
    const { ctx, swell, google } = await listed();
    expect(await refreshStep(ctx, 'run-0', 0)).toEqual({ next: 'stop', reason: 'A newer status refresh took over' });
    expect(google.requests).toHaveLength(0);
    expect((await loadState(swell)).status_refresh).toMatchObject({ run_id: RUN, checked: 0 });
  });

  it('stops, and its progress does not land, when a newer run takes the refresh during the step', async () => {
    const { ctx, swell, google } = await listed();
    const fetch = google.fetch;
    let taken = false;
    const takeover = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!taken) {
        taken = true;
        await startStatusRefresh(ctx, 'run-2');
      }
      return fetch(input, init);
    }) as typeof globalThis.fetch;
    expect(await refreshStep({ ...ctx, fetch: takeover }, RUN, 0)).toEqual({ next: 'stop', reason: 'A newer status refresh took over' });
    expect((await loadState(swell)).status_refresh).toMatchObject({ run_id: 'run-2', checked: 0, status: 'running' });
  });

  it('waits out a rate limit, longer each time, then gives up and says why', async () => {
    const rate = { status: 429, body: { error: { message: 'quota/request_rate_too_high' } } };
    const { ctx, swell } = await listed([MUG], { batch: rate });
    expect(await refreshStep(ctx, RUN, 0)).toEqual({ next: 'wait', until: at(NOW + 30_000), failed: true });
    // The hourly check counts from the end of the wait.
    expect((await loadState(swell)).status_refresh).toMatchObject({ status: 'running', date_progress: at(NOW + 30_000) });
    expect(await refreshStep(ctx, RUN, 2)).toMatchObject({ until: at(NOW + 120_000) });
    expect(await refreshStep(ctx, RUN, MAX_FAILURES - 1)).toEqual({ next: 'stop', reason: 'quota/request_rate_too_high' });
    expect((await loadState(swell)).status_refresh).toMatchObject({ status: 'done', error: 'quota/request_rate_too_high' });
    expect((await loadState(swell)).summary ?? null).toBeNull();
  });

  it('sleeps until noon UTC when the daily quota is gone, without counting it as a failure', async () => {
    const { ctx } = await listed([MUG], { batch: { status: 429, body: { error: { message: 'quota/daily_limit_exceeded' } } } });
    expect(await refreshStep(ctx, RUN, 0)).toEqual({ next: 'wait', until: at(Date.UTC(2026, 9, 15, 12)), failed: false });
  });

  it('marks the connection broken and stops when Google refuses the key', async () => {
    const { ctx, swell } = await listed(
      [MUG],
      { token: { status: 400, body: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } } },
      { access_token: null, access_token_expires: null },
    );
    expect(await refreshStep(ctx, RUN, 0)).toMatchObject({ next: 'stop' });
    expect(await loadConnection(swell)).toMatchObject({ status: 'broken' });
  });

  it('stops when the store was disconnected', async () => {
    const { ctx, google } = await listed([MUG], {}, { status: 'disconnected' });
    expect(await refreshStep(ctx, RUN, 0)).toEqual({ next: 'stop', reason: 'Google Merchant Center was disconnected' });
    expect(google.requests).toHaveLength(0);
  });
});

describe('failStatusRefresh', () => {
  it('says why on the refresh its run owns, and leaves a newer run’s alone', async () => {
    const { ctx, swell } = await listed();
    await failStatusRefresh(ctx, RUN, 'Swell was down');
    expect((await loadState(swell)).status_refresh).toMatchObject({ status: 'done', error: 'Swell was down' });
    await startStatusRefresh(ctx, 'run-2');
    await failStatusRefresh(ctx, RUN, 'late');
    expect((await loadState(swell)).status_refresh).toMatchObject({ status: 'running', run_id: 'run-2', error: null });
  });
});
