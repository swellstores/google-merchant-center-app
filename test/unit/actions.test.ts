import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CatalogSync, { config as catalogConfig } from '../../functions/catalog-sync';
import disconnectAction, { config as disconnectConfig } from '../../functions/disconnect';
import resendAction, { config as resendConfig } from '../../functions/resend-product';
import StatusRefresh, { config as refreshConfig } from '../../functions/status-refresh';
import { JOB_PAGE } from '../../functions/lib/sync/full-sync';
import { createFakeGoogle } from '../helpers/fake-google';
import { createFakeSwell } from '../helpers/fake-swell';
import { createMockRequest } from '../helpers/mock-request';
import { loadState } from '../helpers/store';

const APP = 'google_merchant_center';
// The functions run on the real clock: a token that never expires keeps Google out of these tests.
const CONNECTED = { status: 'connected', merchant_id: '123', private_key: 'SECRET-KEY', access_token: 'SECRET-TOKEN', access_token_expires: '2999-01-01T00:00:00Z' };
const PID = 'a'.repeat(24);
const STORE = { id: 'test-store', url: 'https://test-store.swell.store' };

const actionRequest = (swell: unknown, data: Record<string, unknown>) => createMockRequest({ swell: swell as any, data, appId: APP, store: STORE });

/** A workflow run's request; its client has no `workflows`, as on the platform. */
const workflowRequest = (swell: unknown, data: Record<string, unknown> = {}) =>
  ({ swell, appId: APP, store: STORE, data, workflow: { workflow_instance_id: 'wf-1', trigger: 'action' } }) as unknown as SwellWorkflowRequest;

/** Runs every step at once, the way a run with no failures goes. */
const steps = () => {
  const names: string[] = [];
  const step = {
    do: async (name: string, ...rest: unknown[]) => {
      names.push(name);
      return (rest.at(-1) as () => Promise<unknown>)();
    },
    sleep: async () => undefined,
    sleepUntil: async () => undefined,
  } as unknown as SwellWorkflowStep;
  return { step, names };
};

// The functions build their context from the request, with the global fetch: Google is the fake one.
beforeEach(() => {
  vi.stubGlobal('fetch', createFakeGoogle().fetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('actions and workflows', () => {
  it('are actions the dashboard can start, and nothing else', () => {
    expect(catalogConfig).toMatchObject({ kind: 'workflow', action: true });
    expect(refreshConfig).toMatchObject({ kind: 'workflow', action: true });
    expect(disconnectConfig).toEqual({ description: expect.any(String), action: true });
    expect(resendConfig).toEqual({ description: expect.any(String), action: true });
  });
});

describe('catalog-sync workflow', () => {
  it('takes the catalog sync for its run and queues every product', async () => {
    const products = Array.from({ length: JOB_PAGE + 1 }, (_, i) => ({ id: `p${String(i).padStart(3, '0')}` }));
    const { swell, collections } = createFakeSwell({ connection: CONNECTED, products });
    const { step, names } = steps();
    expect(await new CatalogSync().run(workflowRequest(swell), step)).toEqual({ next: 'done' });
    expect(names).toEqual(['start', 'queue 1']);
    expect((await loadState(swell)).full_sync).toMatchObject({ run_id: 'wf-1', status: 'done', done: JOB_PAGE + 1 });
    expect(collections['/queue-items']).toHaveLength(JOB_PAGE + 1);
  });

  it('fails on a store that is not connected, without a job', async () => {
    const { swell, collections } = createFakeSwell();
    await expect(new CatalogSync().run(workflowRequest(swell), steps().step)).rejects.toMatchObject({ code: 'not_connected' });
    expect(collections['/sync-states']).toEqual([]);
  });

  it('records why a step failed on the job, then fails the run', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { swell, refuse } = createFakeSwell({ connection: CONNECTED, products: [{ id: 'p1' }] });
    refuse((method, url) => (method === 'get' && url === '/products' ? 'Swell was down' : null));
    const { step, names } = steps();
    await expect(new CatalogSync().run(workflowRequest(swell), step)).rejects.toThrow('Swell was down');
    expect(names).toEqual(['start', 'queue 1', 'record the failure']);
    expect((await loadState(swell)).full_sync).toMatchObject({ status: 'done', error: expect.stringContaining('Swell was down') });
    vi.restoreAllMocks();
  });
});

describe('status-refresh workflow', () => {
  it('takes the status refresh for its run', async () => {
    const { swell } = createFakeSwell({ connection: CONNECTED });
    // No markets: the refresh has nothing to ask Google about.
    const { step, names } = steps();
    const result = await new StatusRefresh().run(workflowRequest(swell), step);
    expect(result).toEqual({ next: 'done' });
    expect(names).toEqual(['start', 'check 1']);
    expect((await loadState(swell)).status_refresh).toMatchObject({ run_id: 'wf-1', status: 'done' });
  });
});

describe('disconnect action', () => {
  it('disconnects and says what happens to the products', async () => {
    // No market has a data source, so there is nothing to remove in Google.
    const { swell } = createFakeSwell({ connection: CONNECTED });
    expect(await disconnectAction(actionRequest(swell, { remove_products: false }))).toEqual({ message: 'Disconnected.' });
    const again = createFakeSwell({ connection: CONNECTED });
    expect(await disconnectAction(actionRequest(again.swell, { remove_products: true }))).toEqual({
      message: 'Disconnected. Google removes the products within a few hours.',
    });
  });

  it('says when the products could not be removed', async () => {
    const { swell } = createFakeSwell({ connection: { status: 'connected', merchant_id: '123' } });
    expect(await disconnectAction(actionRequest(swell, { remove_products: true }))).toEqual({
      message: expect.stringMatching(/^Disconnected\. Products could not be removed from Google: /),
    });
  });
});

describe('resend-product action', () => {
  it('queues the product the action ran on', async () => {
    const { swell, collections } = createFakeSwell({ connection: CONNECTED });
    expect(await resendAction(actionRequest(swell, { $action: { record_id: PID } }))).toEqual({ message: expect.stringContaining('Queued') });
    expect(collections['/queue-items']).toEqual([expect.objectContaining({ product_id: PID, kind: 'full' })]);
  });

  it('fails with a message the dashboard shows when the store is not connected or the id is not a product', async () => {
    const { swell, collections } = createFakeSwell();
    await expect(resendAction(actionRequest(swell, { $action: { record_id: PID } }))).rejects.toMatchObject({
      message: expect.stringContaining('not connected'),
      status: 409,
    });
    await expect(resendAction(actionRequest(swell, { $action: { record_id: 'nope' } }))).rejects.toMatchObject({ status: 400 });
    expect(collections['/queue-items']).toEqual([]);
  });
});
