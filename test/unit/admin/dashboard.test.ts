import { describe, expect, it } from 'vitest';
import { dashboardView } from '../../../functions/lib/admin/dashboard';
import { fixedClock, NOW, testContext } from '../../helpers/context';
import { batchesOf, createFakeSwell } from '../../helpers/fake-swell';
import { loadState, saveState } from '../../helpers/store';

const at = (ms: number) => new Date(ms).toISOString();
const CONNECTED = { status: 'connected', merchant_id: '123', private_key: 'SECRET-KEY', access_token: 'SECRET-TOKEN', client_email: 'sa@x.iam' };
const MARKET = { country: 'US', language: 'en', currency: 'USD', link_template: 'https://x.example.com/{slug}', data_source: 'accounts/123/dataSources/1' };

function setup(connection: Record<string, unknown> | null = CONNECTED) {
  const fake = createFakeSwell({ connection: connection ?? undefined, markets: [MARKET] });
  return { ...fake, ctx: testContext(fake.swell, undefined, fixedClock(NOW)) };
}

describe('dashboardView', () => {
  it('is one batch read and carries no key or token', async () => {
    const { ctx, swell } = setup();
    const view = await dashboardView(ctx);
    expect(batchesOf(swell)).toHaveLength(1);
    expect(swell.get).not.toHaveBeenCalled();
    expect(view).toMatchObject({
      connection: { status: 'connected', merchant_id: '123', last_error: null },
      summary: null,
      refresh: null,
      full_sync: null,
      queue: 0,
      paused_until: null,
      last_error: null,
      markets: [{ country: 'US', language: 'en', currency: 'USD' }],
    });
    expect(JSON.stringify(view)).not.toMatch(/SECRET|link_template|data_source/);
  });

  it('the dashboard view carries the stored reasons and the Merchant Center link', async () => {
    const { ctx, swell } = setup();
    const { id } = await loadState(swell);
    const reasons = [{ source: 'requirement', program: 'free-listings', code: 'HAS_WEBSITE', title: 'No website URL', action: 'Add it.', documentation: null, countries: ['US'] }];
    await saveState(swell, id, { account_check: { $set: { reasons, date_checked: at(NOW) } } });
    expect((await dashboardView(ctx)).account).toEqual({ reasons, merchant_url: 'https://merchants.google.com/mc/overview?a=123' });
  });

  it('no stored reasons, no card', async () => {
    const { ctx, swell } = setup();
    expect((await dashboardView(ctx)).account).toEqual({ reasons: [], merchant_url: 'https://merchants.google.com/mc/overview?a=123' });
    const { id } = await loadState(swell);
    await saveState(swell, id, { account_check: { $set: { reasons: [], date_checked: at(NOW) } } });
    expect((await dashboardView(ctx)).account.reasons).toEqual([]);
    const none = setup(null);
    expect((await dashboardView(none.ctx)).account).toEqual({ reasons: [], merchant_url: null });
  });

  it('shows a quota pause only while it lasts', async () => {
    const { ctx, swell } = setup();
    const { id } = await loadState(swell);
    await saveState(swell, id, { quota: { $set: { exhausted_until: at(NOW + 60_000) } } });
    expect((await dashboardView(ctx)).paused_until).toBe(at(NOW + 60_000));
    await saveState(swell, id, { quota: { $set: { exhausted_until: at(NOW - 60_000) } } });
    expect((await dashboardView(ctx)).paused_until).toBeNull();
  });

  it('says why the last run of a job stopped', async () => {
    const { ctx, swell } = setup();
    const { id } = await loadState(swell);
    await saveState(swell, id, { full_sync: { $set: { status: 'done', cursor: 'p1', total: 9, done: 3, date_started: at(NOW), date_finished: at(NOW), error: 'Swell was down' } } });
    expect((await dashboardView(ctx)).full_sync).toMatchObject({ status: 'done', error: 'Swell was down' });
  });
});
