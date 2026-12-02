import { describe, expect, it } from 'vitest';
import { CATALOG_STEP_MS, catalogStep, failCatalogSync, JOB_PAGE, startCatalogSync } from '../../../functions/lib/sync/full-sync';
import { newFullSyncJob } from '../../../functions/lib/sync/state';
import { fixedClock, NOW, steppingClock, testContext } from '../../helpers/context';
import { batchesOf, createFakeSwell } from '../../helpers/fake-swell';
import { enqueue, loadAlarm, loadState, saveState, setAlarm, takeQueue } from '../../helpers/store';

const at = (ms: number) => new Date(ms).toISOString();
const CONNECTED = { status: 'connected', merchant_id: '123' };
const product = (n: number) => ({ id: n.toString(16).padStart(24, '0'), name: `P${n}`, slug: `p${n}` });
const catalog = (n: number) => Array.from({ length: n }, (_, i) => product(i + 1));
const RUN = 'run-1';

function setup(products = catalog(3), connection: Record<string, unknown> | undefined = CONNECTED, clock = fixedClock()) {
  const fake = createFakeSwell({ products, connection });
  return { ...fake, ctx: testContext(fake.swell, undefined, clock) };
}

/** A store whose catalog sync `runId` owns. */
async function owned(products = catalog(3), runId = RUN, clock = fixedClock()) {
  const store = setup(products, CONNECTED, clock);
  await startCatalogSync(store.ctx, runId);
  return store;
}

describe('startCatalogSync', () => {
  it('takes a new job from the first product for its run', async () => {
    const { ctx, swell } = setup();
    expect(await startCatalogSync(ctx, RUN)).toMatchObject({ status: 'running', run_id: RUN, cursor: null, done: 0 });
    expect((await loadState(swell)).full_sync).toEqual(newFullSyncJob(NOW, RUN));
  });

  it('takes a running job over from another run: the older one stops at its next step', async () => {
    const { ctx, swell } = await owned();
    await startCatalogSync(ctx, 'run-2');
    expect((await loadState(swell)).full_sync).toMatchObject({ run_id: 'run-2', cursor: null });
    expect(await catalogStep(ctx, RUN)).toEqual({ next: 'stop', reason: 'A newer catalog sync took over' });
  });

  it('resumes a running job from its cursor, and starts anew when there is none to resume', async () => {
    const { ctx, swell } = await owned();
    const { id } = await loadState(swell);
    await saveState(swell, id, { full_sync: { $set: { ...newFullSyncJob(NOW - 7_200_000, RUN), cursor: 'p9', done: 50, total: 80 } } });
    const later = { ...ctx, now: fixedClock(NOW + 60_000) };
    expect(await startCatalogSync(later, 'run-2', true)).toMatchObject({ run_id: 'run-2', cursor: 'p9', done: 50, date_progress: at(NOW + 60_000) });
    await saveState(swell, id, { full_sync: { $set: { ...newFullSyncJob(NOW, 'run-2'), status: 'done' } } });
    expect(await startCatalogSync(later, 'run-3', true)).toMatchObject({ run_id: 'run-3', cursor: null, done: 0 });
  });

  it('is refused on a store that is not connected', async () => {
    const { ctx, collections } = setup(catalog(1), { ...CONNECTED, status: 'broken' });
    await expect(startCatalogSync(ctx, RUN)).rejects.toMatchObject({ code: 'not_connected', status: 409 });
    expect(collections['/sync-states']).toHaveLength(0);
  });
});

describe('catalogStep', () => {
  it('queues the catalog as full changes, arms the courier and finishes', async () => {
    const products = catalog(JOB_PAGE + 3);
    const { ctx, swell, collections } = await owned(products);
    expect(await catalogStep(ctx, RUN)).toEqual({ next: 'done' });
    expect(collections['/queue-items'].map((item) => [item.product_id, item.kind])).toEqual(products.map((p) => [p.id, 'full']).sort());
    expect((await loadState(swell)).full_sync).toMatchObject({ status: 'done', done: JOB_PAGE + 3, total: JOB_PAGE + 3, date_finished: at(NOW), error: null });
    expect((await loadAlarm(swell)).wake_at).toBe(at(NOW + 15_000));
  });

  it('takes a page in three round trips: the page with the alarm, its queue items, the writes', async () => {
    const { ctx, swell } = await owned(catalog(2));
    swell.post.mockClear();
    await catalogStep(ctx, RUN);
    const [check, page, items, writes] = batchesOf(swell).map((batch) => batch.map((op) => `${op.method} ${op.url.replace(/\/[0-9a-f]{24}$/, '/:id')}`));
    expect(check).toEqual(['get /connections', 'get /sync-states']);
    expect(page).toEqual(['get /products', 'get /alarms']);
    expect(items).toEqual(['get /queue-items']);
    expect(writes).toEqual(['put /sync-states/:id', 'post /queue-items', 'post /queue-items', 'post /alarms']);
    expect(batchesOf(swell)[1][0].data).toMatchObject({ fields: 'id', limit: JOB_PAGE, sort: 'id asc' });
    expect(batchesOf(swell)[3][0].data).toMatchObject({ where: { 'full_sync.run_id': RUN } });
  });

  it('merges a product already in the queue into one full item', async () => {
    const [first, second] = catalog(2);
    const { ctx, swell, collections } = await owned([first, second]);
    await enqueue(swell, { productId: first.id, kind: 'light' });
    await catalogStep(ctx, RUN);
    expect(collections['/queue-items'].map((item) => [item.product_id, item.kind])).toEqual([
      [first.id, 'full'],
      [second.id, 'full'],
    ]);
  });

  it('keeps a later alarm: a back-off or the quota pause holds', async () => {
    const { ctx, swell } = await owned();
    await setAlarm(ctx, NOW + 600_000);
    await catalogStep(ctx, RUN);
    expect((await loadAlarm(swell)).wake_at).toBe(at(NOW + 600_000));
  });

  it('ends a step when its time is up and goes on from the cursor in the next', async () => {
    const products = catalog(3 * JOB_PAGE);
    const { ctx, swell } = await owned(products, RUN, steppingClock(NOW, CATALOG_STEP_MS / 2));
    expect(await catalogStep(ctx, RUN)).toEqual({ next: 'more' });
    const job = (await loadState(swell)).full_sync!;
    expect(job).toMatchObject({ status: 'running', total: 3 * JOB_PAGE });
    expect(job.done).toBeLessThan(3 * JOB_PAGE);
    expect(job.cursor).toBe(products[job.done - 1].id);
    while ((await catalogStep(ctx, RUN)).next === 'more');
    expect((await loadState(swell)).full_sync).toMatchObject({ status: 'done', done: 3 * JOB_PAGE });
    expect(await takeQueue(swell, 1000)).toHaveLength(3 * JOB_PAGE);
  });

  it('stops, and its progress does not land, when a newer run takes the job during the step', async () => {
    const { ctx, swell } = await owned();
    const post = swell.post.getMockImplementation()!;
    // A newer run starts while this step reads its page.
    swell.post.mockImplementation(async (url: string, data: any) => {
      if (url === '/:batch' && data.some((op: any) => op.url === '/products')) await startCatalogSync(ctx, 'run-2');
      return post(url, data);
    });
    expect(await catalogStep(ctx, RUN)).toEqual({ next: 'stop', reason: 'A newer catalog sync took over' });
    expect((await loadState(swell)).full_sync).toMatchObject({ run_id: 'run-2', done: 0, status: 'running' });
  });

  it('stops when the store was disconnected', async () => {
    const { ctx, swell, collections } = await owned();
    await swell.put(`/connections/${collections['/connections'][0].id}`, { status: 'disconnected' });
    expect(await catalogStep(ctx, RUN)).toEqual({ next: 'stop', reason: 'Google Merchant Center was disconnected' });
    expect(collections['/queue-items']).toHaveLength(0);
  });
});

describe('failCatalogSync', () => {
  it('says why on the job its run owns, and leaves a newer run’s job alone', async () => {
    const { ctx, swell } = await owned();
    await failCatalogSync(ctx, RUN, 'Swell was down');
    expect((await loadState(swell)).full_sync).toMatchObject({ status: 'done', error: 'Swell was down', date_finished: at(NOW) });
    await startCatalogSync(ctx, 'run-2');
    await failCatalogSync(ctx, RUN, 'late');
    expect((await loadState(swell)).full_sync).toMatchObject({ status: 'running', run_id: 'run-2', error: null });
  });
});
