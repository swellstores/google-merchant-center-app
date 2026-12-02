import { beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConnection } from '../../../functions/lib/connection/store';
import { loadMarkets } from '../../../functions/lib/connection/markets';
import { BACKOFF_MS, COURIER_BUDGET_MS, NEXT_RUN_MS, pacedDelay, PASS_PRODUCTS, runCourier } from '../../../functions/lib/sync/courier';
import { MAX_ATTEMPTS, queueChange } from '../../../functions/lib/sync/queue';
import type { ServiceAccountKey } from '../../../functions/lib/google/jwt';
import { APP_ID, fixedClock, NOW, slowServices, testContext } from '../../helpers/context';
import { createFakeGoogle, type FakeGoogleOptions } from '../../helpers/fake-google';
import { batchesOf, createFakeSwell, roundTrips } from '../../helpers/fake-swell';
import { makeServiceAccountKey } from '../../helpers/keys';
import { enqueue, loadAlarm, loadState, queueCount, saveState, setAlarm } from '../../helpers/store';

let key: ServiceAccountKey;
beforeAll(async () => {
  ({ key } = await makeServiceAccountKey());
});

const at = (ms: number) => new Date(ms).toISOString();
const DS = 'accounts/123/dataSources/1';
const MUG = { id: 'p1', name: 'Mug', slug: 'mug', active: true, price: 12, images: [{ file: { url: 'https://cdn.example.com/mug.jpg' } }] };

function setup(googleOptions: FakeGoogleOptions = {}, connection: Record<string, any> = {}) {
  return setupMany([MUG], googleOptions, connection);
}

function setupMany(
  products: Record<string, any>[],
  googleOptions: FakeGoogleOptions = {},
  connection: Record<string, any> = {},
  market: Record<string, any> = {},
) {
  const google = createFakeGoogle(googleOptions);
  const fake = createFakeSwell({
    products,
    connection: {
      status: 'connected',
      merchant_id: '123',
      client_email: key.client_email,
      private_key: key.private_key,
      access_token: 'cached',
      access_token_expires: at(NOW + 3600_000),
      ...connection,
    },
    markets: [{ country: 'US', language: 'en', currency: 'USD', link_template: 'https://shop.example.com/products/{slug}', ...market }],
  });
  return { google, ...fake, ctx: testContext(fake.swell, google.fetch) };
}

/** A store that ran before: its market has a data source and the quota is known. */
async function steady(products: Record<string, any>[] = [MUG], googleOptions: FakeGoogleOptions = {}, connection: Record<string, any> = {}) {
  const store = setupMany(products, googleOptions, connection, { data_source: DS });
  const state = await loadState(store.swell);
  await saveState(store.swell, state.id, { quota: { $set: { minute_limit: 300, daily_limit: 5000, date_checked: at(NOW) } } });
  await loadAlarm(store.swell);
  return store;
}

const opsOf = (batch: { method: string; url: string }[]) => batch.map((op) => `${op.method} ${op.url.replace(/\/[0-9a-f]{24}$/, '/:id')}`);

const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...MUG, id: `p${String(i).padStart(2, '0')}`, slug: `p${i}` }));

function forget(swell: ReturnType<typeof createFakeSwell>['swell']) {
  swell.get.mockClear();
  swell.post.mockClear();
  swell.put.mockClear();
  swell.delete.mockClear();
}

describe('runCourier', () => {
  it('clears the alarm when Google is not connected', async () => {
    const { ctx, swell } = setup({}, { status: 'disconnected' });
    expect(await runCourier(ctx)).toEqual({ next: 'idle', sent: 0 });
    expect((await loadAlarm(swell)).wake_at).toBeNull();
  });

  it('creates the market’s data source, sends the queue and goes idle', async () => {
    const { ctx, swell, google } = setup();
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    expect(await runCourier(ctx)).toEqual({ next: 'idle', sent: 1 });
    expect((await loadMarkets(swell))[0].data_source).toBe('accounts/123/dataSources/1');
    expect(google.inputs.size).toBe(1);
    expect(await queueCount(swell)).toBe(0);
    expect((await loadAlarm(swell)).wake_at).toBeNull();
  });

  it('leaves no dead-man alarm when there is nothing to do', async () => {
    const { ctx, swell } = setup();
    expect(await runCourier(ctx)).toEqual({ next: 'idle', sent: 0 });
    expect(batchesOf(swell).flat().filter((op) => op.url.startsWith('/alarms') && op.method !== 'get')).toEqual([]);
    expect(swell.put).not.toHaveBeenCalled();
  });

  it('re-arms after an unexpected error, then fails the run', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { ctx, swell, refuse } = setup();
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    refuse((method, url) => (url === '/products' ? 'boom' : null));
    await expect(runCourier(ctx)).rejects.toThrow('boom');
    refuse(() => null);
    log.mockRestore();
    expect((await loadAlarm(swell)).wake_at).toBe(at(NOW + BACKOFF_MS));
    expect(await queueCount(swell)).toBe(1);
  });

  it('does not retry kept units in the same run', async () => {
    const products: Record<string, any>[] = many(PASS_PRODUCTS + 3);
    // Google lost the offer of a light update: the unit is kept as full, and the run has no failure.
    products[0] = { ...products[0], $app: { [APP_ID]: { input_ids: ['en~US~p00'] } } };
    const { ctx, swell, collections, google } = setupMany(products);
    await enqueue(swell, { productId: 'p00', kind: 'light' });
    for (const p of products.slice(1)) await enqueue(swell, { productId: p.id, kind: 'full' });
    expect((await runCourier(ctx)).next).toBe('soon');
    expect(google.batches()).toBe(1);
    expect(collections['/queue-items'].map((q) => [q.product_id, q.kind])).toEqual([['p00', 'full'], ['p07', 'full'], ['p08', 'full'], ['p09', 'full']]);
  });

  it('re-sends a product whose queue item a run removed between enqueue’s read and its write', async () => {
    const sent = { ...MUG, $app: { [APP_ID]: { input_ids: ['en~US~p1'] } } };
    const { ctx, swell, collections, google } = await steady([sent]);
    google.inputs.set(`${DS}|en~US~p1`, { offerId: 'p1', productAttributes: { title: 'Old' } });
    await enqueue(swell, { productId: 'p1', kind: 'light', inputIds: ['en~US~p1'] });
    // A courier run settles the item just after enqueue read it.
    const post = swell.post.getMockImplementation()!;
    swell.post.mockImplementation(async (url: string, data: any) => {
      if (url === '/:batch' && data.some((op: any) => op.method === 'put' && op.url.startsWith('/queue-items/'))) collections['/queue-items'].length = 0;
      return post(url, data);
    });
    await queueChange(ctx, { productId: 'p1', kind: 'full' });
    swell.post.mockImplementation(post);
    expect(collections['/queue-items']).toEqual([expect.objectContaining({ product_id: 'p1', kind: 'full' })]);
    await runCourier(ctx);
    expect(google.inputs.get(`${DS}|en~US~p1`)?.productAttributes.title).toBe('Mug');
  });

  it('deletes what an update sent when its product is gone and its delete is not in the run', async () => {
    const { ctx, collections, google } = await steady([]);
    collections['/queue-items'].push({ id: 'a', product_id: 'p1', kind: 'full', input_ids: [], done_input_ids: ['en~US~v3'], revision: 0, attempts: 0 });
    google.inputs.set(`${DS}|en~US~v3`, {});
    await runCourier(ctx);
    expect(google.inputs.has(`${DS}|en~US~v3`)).toBe(false);
    expect(collections['/queue-items']).toEqual([]);
  });

  it('finishes deleting a gone product’s update with more offers than a run can send', async () => {
    const { swell, collections, google } = await steady([]);
    const ids = Array.from({ length: 150 }, (_, i) => `en~US~v${i}`);
    // 100 offers sent in this revision, 50 listed from before; then the product was deleted.
    collections['/queue-items'].push({ id: 'a', product_id: 'p1', kind: 'full', input_ids: ids.slice(100), done_input_ids: ids.slice(0, 100), revision: 0, attempts: 0 });
    ids.forEach((id) => google.inputs.set(`${DS}|${id}`, {}));
    let runs = 0;
    // At 1.3 s a Swell round trip and 1.5 s a Google call one batch of 100 fits in a run.
    while (collections['/queue-items'].length && runs < 6) {
      const slow = slowServices(swell, google.fetch, { swellMs: 1300, googleMs: 1500 }, NOW + runs * 600_000);
      await runCourier(testContext(slow.swell, slow.fetch, slow.now));
      runs++;
    }
    expect(google.batches()).toBe(runs);
    expect(google.inputs.size).toBe(0);
    expect(collections['/queue-items']).toEqual([]);
    expect(runs).toBe(2);
  });

  it('deletes every offer of a product deleted with its variants in one burst', async () => {
    const tee = {
      ...MUG,
      variants: { results: [{ id: 'v1', name: 'S', active: true }, { id: 'v2', name: 'M', active: true }] },
      $app: { [APP_ID]: { input_ids: ['en~US~v1', 'en~US~v2'] } },
    };
    const { ctx, swell, collections, google } = await steady([tee]);
    google.inputs.set(`${DS}|en~US~v1`, {});
    google.inputs.set(`${DS}|en~US~v2`, {});
    await enqueue(swell, { productId: 'p1', kind: 'light' });
    collections['/products'].length = 0;
    // product.deleted and both product.variant.deleted arrive within ~150 ms: every
    // read is made before any write, and the delete is written first.
    await Promise.all([
      queueChange(ctx, { productId: 'p1', kind: 'delete', inputIds: ['en~US~v1', 'en~US~v2'] }),
      queueChange(ctx, { productId: 'p1', kind: 'full' }),
      queueChange(ctx, { productId: 'p1', kind: 'full' }),
    ]);
    await runCourier(ctx);
    expect([...google.inputs.keys()]).toEqual([]);
    expect(collections['/queue-items']).toEqual([]);
  });

  it('deletes a product the merchant deleted while Google rate-limited it', async () => {
    const sent = { ...MUG, $app: { [APP_ID]: { input_ids: ['en~US~p1'] } } };
    const options: FakeGoogleOptions = { offerErrors: { p1: { status: 429, body: { error: { message: 'quota/request_rate_too_high' } } } } };
    const { ctx, swell, collections, google } = await steady([sent], options);
    google.inputs.set(`${DS}|en~US~p1`, {});
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    // The merchant deletes the product after the run re-read its items and before it settles them.
    const post = swell.post.getMockImplementation()!;
    let deleted = false;
    swell.post.mockImplementation(async (url: string, data: any) => {
      const answer = await post(url, data);
      if (url === '/:batch' && !deleted && data.some((op: any) => op.method === 'get' && op.url === '/queue-items' && op.data?.where?.id)) {
        deleted = true;
        collections['/products'].length = 0;
        await queueChange(ctx, { productId: 'p1', kind: 'delete', inputIds: ['en~US~p1'] });
      }
      return answer;
    });
    expect((await runCourier(ctx)).next).toBe('later');
    swell.post.mockImplementation(post);
    delete options.offerErrors!.p1;
    await runCourier(testContext(swell, google.fetch, fixedClock(NOW + 60_000)));
    expect(google.inputs.has(`${DS}|en~US~p1`)).toBe(false);
    expect(collections['/queue-items']).toEqual([]);
  });

  it('backs off after a rate limit and keeps the queue', async () => {
    const { ctx, swell } = setup({ batch: { status: 429, body: { error: { message: 'quota/request_rate_too_high' } } } });
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    expect((await runCourier(ctx)).next).toBe('later');
    expect(await queueCount(swell)).toBe(1);
    expect((await loadState(swell)).backoff).toBe(1);
    expect((await loadAlarm(swell)).wake_at).toBe(at(NOW + 30_000));
  });

  it('backs off after a part-level 429 without charging an attempt', async () => {
    const rate = { status: 429, body: { error: { message: 'quota/request_rate_too_high' } } };
    const { ctx, swell, collections } = setup({ offerErrors: { p1: rate } });
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    expect((await runCourier(ctx)).next).toBe('later');
    expect(collections['/queue-items']).toEqual([expect.objectContaining({ product_id: 'p1', attempts: 0 })]);
    expect((await loadAlarm(swell)).wake_at).toBe(at(NOW + 30_000));
  });

  it('reads the quota on its first run', async () => {
    const { ctx, swell } = setup();
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    await runCourier(ctx);
    expect((await loadState(swell)).quota).toMatchObject({ minute_limit: 300, daily_limit: 5000, date_checked: at(NOW) });
  });

  it('pauses until noon UTC when the daily quota is gone', async () => {
    const { ctx, swell } = setup({ batch: { status: 429, body: { error: { message: 'quota/daily_limit_exceeded' } } } });
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    expect((await runCourier(ctx)).next).toBe('paused');
    const noon = Date.UTC(2026, 9, 15, 12);
    expect((await loadState(swell)).quota).toMatchObject({ exhausted_until: at(noon) });
    expect((await loadAlarm(swell)).wake_at).toBe(at(noon));
  });

  it('keeps the queue and moves the alarm to the end of the pause, without asking Google', async () => {
    const { ctx, swell, google } = await steady();
    const noon = Date.UTC(2026, 9, 15, 12);
    await saveState(swell, (await loadState(swell)).id, { quota: { $set: { minute_limit: 300, exhausted_until: at(noon) } } });
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    expect(await runCourier(ctx)).toEqual({ next: 'paused', sent: 0 });
    expect(google.requests).toHaveLength(0);
    expect((await loadAlarm(swell)).wake_at).toBe(at(noon));
    expect(await queueCount(swell)).toBe(1);
  });

  it('marks the connection broken when Google refuses the key', async () => {
    const { ctx, swell } = setup(
      { token: { status: 400, body: { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' } } },
      { access_token: null, access_token_expires: null },
    );
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    expect((await runCourier(ctx)).next).toBe('idle');
    expect(await loadConnection(swell)).toMatchObject({ status: 'broken', last_error: 'Invalid JWT Signature.' });
    expect((await loadAlarm(swell)).wake_at).toBeNull();
  });
});

describe('runCourier round trips', () => {
  it('sends a queue in four round trips: the start, the products, the results, the settling', async () => {
    const { ctx, swell, google } = await steady();
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    forget(swell);
    expect(await runCourier(ctx)).toEqual({ next: 'idle', sent: 1 });
    expect(google.inputs.size).toBe(1);
    const [start, products, sent, end] = batchesOf(swell);
    expect(opsOf(start)).toEqual(['get /connections', 'get /sync-states', 'get /alarms', 'get /markets', 'get /queue-items']);
    expect(opsOf(products)).toEqual(['get /products']);
    expect(products[0].data).toMatchObject({ where: { id: { $in: ['p1'] } }, expand: ['variants:1000'] });
    expect(opsOf(sent)).toEqual(['put /products/p1', 'get /queue-items']);
    // The alarm was clear and the state has nothing new: the end only settles the queue.
    expect(opsOf(end)).toEqual(['delete /queue-items/:id']);
    expect(swell.get).not.toHaveBeenCalled();
    expect(swell.put).not.toHaveBeenCalled();
    expect(swell.delete).not.toHaveBeenCalled();
    expect(roundTrips(swell)).toBe(4);
  });

  it('creates a missing state with its last write', async () => {
    const { ctx, swell, collections } = await steady();
    collections['/sync-states'].length = 0;
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    forget(swell);
    await runCourier(ctx);
    expect(opsOf(batchesOf(swell).at(-1)!)).toEqual(['delete /queue-items/:id', 'post /sync-states']);
    expect(collections['/sync-states']).toEqual([expect.objectContaining({ backoff: 0, quota: expect.objectContaining({ minute_limit: 300 }) })]);
  });

  it('clears the alarm in one write when not connected, and writes nothing when it is clear', async () => {
    const { ctx, swell } = setup({}, { status: 'disconnected' });
    await setAlarm(ctx, NOW + 5_000);
    forget(swell);
    await runCourier(ctx);
    expect(roundTrips(swell)).toBe(2);
    expect((await loadAlarm(swell)).wake_at).toBeNull();
    forget(swell);
    await runCourier(ctx);
    expect(roundTrips(swell)).toBe(1);
  });

  it('settles an idle store in at most one write', async () => {
    const { ctx, swell } = await steady();
    const state = await loadState(swell);
    await saveState(swell, state.id, { backoff: 3, last_error: 'old' });
    await setAlarm(ctx, NOW);
    forget(swell);
    expect(await runCourier(ctx)).toEqual({ next: 'idle', sent: 0 });
    expect(roundTrips(swell)).toBe(2);
    expect(await loadState(swell)).toMatchObject({ backoff: 0, last_error: null });
    expect((await loadAlarm(swell)).wake_at).toBeNull();
    forget(swell);
    await runCourier(ctx);
    expect(roundTrips(swell)).toBe(1);
  });

  it('stops loudly when Swell refuses its start read', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { ctx, refuse } = await steady();
    refuse((method, url) => (url === '/connections' ? 'Permission denied' : null));
    await expect(runCourier(ctx)).rejects.toThrow('Swell refused to read the connection: Permission denied');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('GET /connections: Permission denied'));
    log.mockRestore();
  });

  it('fails the run when Swell refuses its last state write', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { ctx, swell, refuse } = await steady();
    await saveState(swell, (await loadState(swell)).id, { backoff: 1 });
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    refuse((method, url) => (method === 'put' && url.startsWith('/sync-states/') ? 'Permission denied' : null));
    await expect(runCourier(ctx)).rejects.toThrow('Permission denied');
    log.mockRestore();
  });

  it('saves a refreshed token with its next round trip', async () => {
    const { ctx, swell } = await steady([MUG], {}, { access_token: null, access_token_expires: null });
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    forget(swell);
    await runCourier(ctx);
    expect(swell.put).not.toHaveBeenCalled();
    expect(opsOf(batchesOf(swell)[1])).toEqual(['put /connections/:id', 'get /products']);
    expect(await loadConnection(swell)).toMatchObject({ access_token: 'token-1' });
  });

  it('takes the next queue items with a pass’s writes, and reads their products with the settling writes', async () => {
    const products = many(2 * PASS_PRODUCTS + 3);
    const { ctx, swell, collections } = await steady(products);
    for (const p of products) await enqueue(swell, { productId: p.id, kind: 'full' });
    forget(swell);
    expect(await runCourier(ctx)).toEqual({ next: 'idle', sent: 2 * PASS_PRODUCTS + 3 });
    expect(collections['/queue-items']).toHaveLength(0);
    const settles = Array(PASS_PRODUCTS).fill('delete /queue-items/:id');
    expect(batchesOf(swell).map(opsOf).slice(1)).toEqual([
      ['get /products'],
      [...products.slice(0, 7).map((p) => `put /products/${p.id}`), 'get /queue-items', 'get /queue-items'],
      [...settles, 'get /products'],
      [...products.slice(7, 14).map((p) => `put /products/${p.id}`), 'get /queue-items', 'get /queue-items'],
      [...settles, 'get /products'],
      [...products.slice(14).map((p) => `put /products/${p.id}`), 'get /queue-items'],
      settles.slice(0, 3),
    ]);
  });

  it('works a queue of 50 off seven products a pass in batches of at most ten', async () => {
    const products = many(50);
    const { ctx, swell, collections, google } = await steady(products);
    for (const p of products) await enqueue(swell, { productId: p.id, kind: 'full' });
    forget(swell);
    expect(await runCourier(ctx)).toEqual({ next: 'idle', sent: 50 });
    expect(collections['/queue-items']).toHaveLength(0);
    expect(google.batches()).toBe(Math.ceil(50 / PASS_PRODUCTS));
    const batches = batchesOf(swell);
    expect(Math.max(...batches.map((batch) => batch.length))).toBeLessThanOrEqual(10);
    const productReads = batches.flat().filter((op) => op.method === 'get' && op.url === '/products');
    expect(productReads.map((op) => (op.data as any).where.id.$in.length)).toEqual([7, 7, 7, 7, 7, 7, 7, 1]);
  });
});

describe('runCourier timing', () => {
  async function timed(latency: { swellMs: number; googleMs: number }, size = 50) {
    const products = many(size);
    const store = await steady(products);
    for (const p of products) await enqueue(store.swell, { productId: p.id, kind: 'full' });
    const slow = slowServices(store.swell, store.google.fetch, latency);
    const outcome = await runCourier(testContext(slow.swell, slow.fetch, slow.now));
    return { ...store, outcome, took: slow.now() - NOW };
  }

  it('does one pass at 1.2 s a Swell round trip and 1 s a Google call, within 7.5 s', async () => {
    const { outcome, took, google, collections } = await timed({ swellMs: 1200, googleMs: 1000 });
    expect(outcome).toEqual({ next: 'soon', sent: PASS_PRODUCTS });
    expect(google.batches()).toBe(1);
    expect(collections['/queue-items']).toHaveLength(50 - PASS_PRODUCTS);
    // Start read, mark with the products, writes, end: 4 × 1.2 s + 1 s.
    expect(took).toBe(5800);
  });

  it('does several passes on a fast store', async () => {
    const { outcome, took, google } = await timed({ swellMs: 200, googleMs: 800 });
    // A Google call counts as at least 1 s in the gate: 6 passes, not 7.
    expect(google.batches()).toBe(6);
    expect(outcome).toEqual({ next: 'soon', sent: 6 * PASS_PRODUCTS });
    expect(took).toBeLessThan(COURIER_BUDGET_MS);
  });

  it('does one pass at 1.3 s / 1.5 s and ends within 9 s, a give-up ending included', async () => {
    const products = many(PASS_PRODUCTS);
    const outage = { status: 503, body: { error: { message: 'The service is currently unavailable.' } } };
    const store = await steady(products, { offerErrors: Object.fromEntries(products.map((p) => [p.id, outage])) });
    for (const p of products) await enqueue(store.swell, { productId: p.id, kind: 'full' });
    for (const item of store.collections['/queue-items']) item.attempts = MAX_ATTEMPTS - 1;
    const slow = slowServices(store.swell, store.google.fetch, { swellMs: 1300, googleMs: 1500 });
    expect((await runCourier(testContext(slow.swell, slow.fetch, slow.now))).next).toBe('later');
    const end = batchesOf(store.swell).at(-1)!;
    expect(end.length).toBeGreaterThan(10);
    expect(store.collections['/queue-items']).toHaveLength(0);
    // Start, mark with the products, Google, the writes, and an ending of two server waves.
    expect(slow.now() - NOW).toBe(1300 + 1300 + 1500 + 1300 + 2 * 1300);
  });

  it('refreshes the token in a run too short for a pass, so the next run can send', async () => {
    const products = many(10);
    const store = await steady(products, {}, { access_token: null, access_token_expires: null });
    for (const p of products) await enqueue(store.swell, { productId: p.id, kind: 'full' });
    const first = slowServices(store.swell, store.google.fetch, { swellMs: 1300, googleMs: 1500 });
    expect(await runCourier(testContext(first.swell, first.fetch, first.now))).toEqual({ next: 'soon', sent: 0 });
    // Start, the token, the end: the mark, a Google batch, the writes and the end would not fit after the token.
    expect(first.now() - NOW).toBe(1300 + 1500 + 1300);
    expect(await loadConnection(store.swell)).toMatchObject({ access_token: 'token-1' });
    const later = NOW + 60_000;
    const second = slowServices(store.swell, store.google.fetch, { swellMs: 1300, googleMs: 1500 }, later);
    expect(await runCourier(testContext(second.swell, second.fetch, second.now))).toEqual({ next: 'soon', sent: PASS_PRODUCTS });
    expect(second.now() - later).toBe(4 * 1300 + 1500);
  });

  it('does not ask for the quota on every run after Google failed to give it', async () => {
    const store = await steady([MUG], { quotaError: { status: 503, body: { error: { message: 'unavailable' } } } });
    await saveState(store.swell, (await loadState(store.swell)).id, { quota: null });
    await enqueue(store.swell, { productId: 'p1', kind: 'full' });
    await runCourier(store.ctx);
    expect((await loadState(store.swell)).quota).toMatchObject({ date_checked: at(NOW) });
    await enqueue(store.swell, { productId: 'p1', kind: 'full' });
    await runCourier(store.ctx);
    expect(store.google.requests.filter((r) => r.path.startsWith('/quota'))).toHaveLength(1);
  });

  it('says in the log when a store is too slow for even one pass', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { outcome, google, took, swell } = await timed({ swellMs: 2000, googleMs: 1000 }, 3);
    expect(outcome.next).toBe('soon');
    expect(google.batches()).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/2000 ms.*1500 ms/));
    // Not even the mark: the start read and a write that asks to come back.
    expect(took).toBe(4000);
    expect((await loadAlarm(swell)).wake_at).toBe(at(NOW + 2000 + NEXT_RUN_MS));
    warn.mockRestore();
  });
});

describe('pacedDelay', () => {
  it('waits the normal pause without a known limit', () => {
    expect(pacedDelay(100, null)).toBe(NEXT_RUN_MS);
  });

  it('spreads sends under the per-minute limit', () => {
    expect(pacedDelay(10, 600)).toBe(NEXT_RUN_MS);
    expect(pacedDelay(100, 600)).toBe(10_000);
    expect(pacedDelay(100, 120)).toBe(50_000);
  });
});
