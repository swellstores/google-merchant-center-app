import { describe, expect, it } from 'vitest';
import { newStatusRefreshJob } from '../../../functions/lib/status/refresh';
import { LOST_MS, lost, runHourly, STALLED_MS, wakeStalled } from '../../../functions/lib/sync/hourly';
import { newFullSyncJob } from '../../../functions/lib/sync/state';
import { NOW, testContext, withWorkflows } from '../../helpers/context';
import { batchesOf, createFakeSwell, roundTrips } from '../../helpers/fake-swell';
import { enqueue, loadAlarm, loadState, saveState, setAlarm } from '../../helpers/store';

const at = (ms: number) => new Date(ms).toISOString();
const MINUTE = 60_000;

/** A connected store whose last refresh finished a minute ago: nothing is due. */
async function setup(connection: Record<string, unknown> = { status: 'connected', merchant_id: '123' }) {
  const fake = createFakeSwell({ connection });
  const { id } = await loadState(fake.swell);
  await saveState(fake.swell, id, { status_refresh: { $set: { ...newStatusRefreshJob(NOW - 2 * MINUTE, 'run-0'), status: 'done', date_finished: at(NOW - MINUTE) } } });
  await loadAlarm(fake.swell);
  fake.swell.get.mockClear();
  fake.swell.post.mockClear();
  fake.swell.put.mockClear();
  return { ...fake, stateId: id, ...withWorkflows(testContext(fake.swell)) };
}

describe('runHourly', () => {
  it('an idle store costs one round trip and no writes', async () => {
    const { ctx, swell, started } = await setup();
    expect(await runHourly(ctx)).toEqual([]);
    expect(roundTrips(swell)).toBe(1);
    expect(started).toEqual([]);
  });

  it('does nothing while Google is not connected', async () => {
    const { ctx, swell, stateId, started } = await setup({ status: 'broken', merchant_id: '123' });
    await saveState(swell, stateId, { status_refresh: null });
    expect(await runHourly(ctx)).toEqual([]);
    expect(started).toEqual([]);
  });

  it('starts a status refresh when one is due', async () => {
    const { ctx, swell, stateId, started } = await setup();
    await saveState(swell, stateId, { status_refresh: { $set: { ...newStatusRefreshJob(NOW - 2 * 3_600_000, 'run-0'), status: 'done', date_finished: at(NOW - 3_600_000) } } });
    expect(await runHourly(ctx)).toEqual(['status-refresh']);
    expect(started).toEqual([{ name: 'status-refresh' }]);
  });

  it('starts no refresh while a catalog sync runs', async () => {
    const { ctx, swell, stateId, started } = await setup();
    await saveState(swell, stateId, { status_refresh: null, full_sync: { $set: newFullSyncJob(NOW - MINUTE, 'run-1') } });
    await runHourly(ctx);
    expect(started).toEqual([]);
  });

  it('resumes a catalog sync whose run was lost, and restarts a lost refresh', async () => {
    const { ctx, swell, stateId, started } = await setup();
    await saveState(swell, stateId, {
      full_sync: { $set: { ...newFullSyncJob(NOW - 3 * 3_600_000, 'run-1'), cursor: 'p9' } },
      status_refresh: { $set: newStatusRefreshJob(NOW - 2 * 3_600_000, 'run-2') },
    });
    await runHourly(ctx);
    expect(started).toEqual([{ name: 'catalog-sync', params: { resume: true } }, { name: 'status-refresh' }]);
  });

  it('starts the catalog sync that connecting could not start', async () => {
    const { ctx, swell, stateId, started } = await setup();
    await saveState(swell, stateId, { full_sync: { $set: newFullSyncJob(NOW) } });
    await runHourly(ctx);
    expect(started).toEqual([{ name: 'catalog-sync', params: { resume: true } }]);
  });
});

describe('wakeStalled', () => {
  it('wakes the courier for a queue no run is coming for', async () => {
    const { ctx, swell } = await setup();
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    expect(await wakeStalled(ctx)).toBe(true);
    expect((await loadAlarm(swell)).wake_at).toBe(at(NOW));
    expect(batchesOf(swell)).toHaveLength(2);
  });

  it('wakes it for an alarm that rang over a minute ago, and leaves one that just rang or is still to come', async () => {
    const { ctx, swell } = await setup();
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    await setAlarm(ctx, NOW - STALLED_MS - 1);
    expect(await wakeStalled(ctx)).toBe(true);
    await setAlarm(ctx, NOW - STALLED_MS);
    expect(await wakeStalled(ctx)).toBe(false);
    await setAlarm(ctx, NOW + MINUTE);
    expect(await wakeStalled(ctx)).toBe(false);
    expect((await loadAlarm(swell)).wake_at).toBe(at(NOW + MINUTE));
  });

  it('wakes it at the end of the daily quota’s pause', async () => {
    const { ctx, swell, stateId } = await setup();
    await saveState(swell, stateId, { quota: { $set: { exhausted_until: at(NOW + 2 * 3_600_000) } } });
    await enqueue(swell, { productId: 'p1', kind: 'full' });
    await wakeStalled(ctx);
    expect((await loadAlarm(swell)).wake_at).toBe(at(NOW + 2 * 3_600_000));
  });

  it('an empty queue or a store that is not connected costs one read and no write', async () => {
    const { ctx, swell } = await setup();
    expect(await wakeStalled(ctx)).toBe(false);
    expect(roundTrips(swell)).toBe(1);
    const broken = await setup({ status: 'broken', merchant_id: '123' });
    await enqueue(broken.swell, { productId: 'p1', kind: 'full' });
    expect(await wakeStalled(broken.ctx)).toBe(false);
    expect((await loadAlarm(broken.swell)).wake_at ?? null).toBeNull();
  });
});

describe('lost', () => {
  it('a running job no run owns, or whose run has not written for an hour', () => {
    expect(lost(null, NOW)).toBe(false);
    expect(lost({ ...newFullSyncJob(NOW - 2 * LOST_MS, 'r'), status: 'done' }, NOW)).toBe(false);
    expect(lost(newFullSyncJob(NOW), NOW)).toBe(true);
    expect(lost(newFullSyncJob(NOW - LOST_MS, 'r'), NOW)).toBe(false);
    expect(lost(newFullSyncJob(NOW - LOST_MS - 1, 'r'), NOW)).toBe(true);
    // A run sleeping through the quota's pause writes when it means to wake.
    expect(lost({ ...newFullSyncJob(NOW - 3 * LOST_MS, 'r'), date_progress: at(NOW + LOST_MS) }, NOW)).toBe(false);
  });
});
