import { connectionRead, type Connection } from '../connection/store';
import { AppError, type AppContext } from '../context';
import { countOf, listOf, recordOf, swellBatch, type BatchOp } from '../swell-batch';
import { iso } from '../time';
import type { StepOutcome } from '../workflow';
import { alarmRead, armWrite, ENQUEUE_DELAY_MS, type Alarm } from './alarm';
import { enqueueWrite, mergeTarget, productItemsRead, type QueueItem } from './queue';
import { newFullSyncJob, ownedStateWrite, stateRead, stateWrite, type FullSyncJob, type SyncState } from './state';

/** Products queued per page: one read of ids, one of their queue items, one batch of writes. */
export const JOB_PAGE = 50;
/** A step queues pages while this much of its time is left. */
export const CATALOG_STEP_MS = 20_000;

/** The next page of the catalog, ids only. */
export const pageRead = (cursor: string | null): BatchOp => ({
  method: 'get',
  url: '/products',
  data: { ...(cursor ? { where: { id: { $gt: cursor } } } : {}), sort: 'id asc', limit: JOB_PAGE, fields: 'id' },
});

const firstOf = <T>(answer: unknown, what: string): T | null => listOf<T>(answer, what)[0] ?? null;

/**
 * The run takes the catalog sync: a new one from the first product, or with
 * `resume` the one a lost run left, from its cursor. Taking it over is what
 * stops an older run, at its next step.
 */
export async function startCatalogSync(ctx: AppContext, runId: string, resume = false): Promise<FullSyncJob> {
  const answers = await swellBatch(ctx.swell, [connectionRead, stateRead]);
  if (firstOf<Connection>(answers[0], 'the connection')?.status !== 'connected') {
    throw new AppError('not_connected', 'Google Merchant Center is not connected. Connect it in the Connection section first.', 409);
  }
  const state = firstOf<SyncState>(answers[1], 'the sync state');
  const now = ctx.now();
  const current = state?.full_sync;
  const job: FullSyncJob = resume && current?.status === 'running' ? { ...current, run_id: runId, date_progress: iso(now) } : newFullSyncJob(now, runId);
  const [saved] = await swellBatch(ctx.swell, [stateWrite(state?.id, { full_sync: { $set: job } })]);
  recordOf(saved, 'the catalog sync');
  return job;
}

/**
 * One step of the catalog sync: pages of products go into the queue, as
 * `full` changes, while the step has time. The courier sends them, so the
 * catalog and the merchant's edits never race to Google. Each page arms the
 * courier and writes the progress only while the run still owns the job.
 */
export async function catalogStep(ctx: AppContext, runId: string): Promise<StepOutcome> {
  const deadline = ctx.now() + CATALOG_STEP_MS;
  let answers = await swellBatch(ctx.swell, [connectionRead, stateRead]);
  if (firstOf<Connection>(answers[0], 'the connection')?.status !== 'connected') return { next: 'stop', reason: 'Google Merchant Center was disconnected' };
  const state = firstOf<SyncState>(answers[1], 'the sync state');
  let job = state?.full_sync;
  if (!state || !job || job.run_id !== runId) return { next: 'stop', reason: 'A newer catalog sync took over' };

  while (job.status === 'running' && ctx.now() < deadline) {
    answers = await swellBatch(ctx.swell, [pageRead(job.cursor), alarmRead]);
    const ids = listOf<{ id: string }>(answers[0], 'the catalog page').map((product) => product.id);
    const alarm = firstOf<Alarm>(answers[1], 'the alarm');
    const total = job.cursor === null && !job.total ? countOf(answers[0]) : job.total;
    const items = ids.length ? listOf<QueueItem>((await swellBatch(ctx.swell, [productItemsRead(ids)]))[0], 'the queue') : [];

    const now = ctx.now();
    const next: FullSyncJob = { ...job, total, cursor: ids.at(-1) ?? job.cursor, done: job.done + ids.length, date_progress: iso(now) };
    if (ids.length < JOB_PAGE) Object.assign(next, { status: 'done', date_finished: iso(now) });
    const plans = ids.map((productId) => ({ productId, kind: 'full' as const }));
    const wake = ids.length ? armWrite(alarm, now, ENQUEUE_DELAY_MS) : null;
    const writes = [
      ownedStateWrite(state.id, 'full_sync', runId, { full_sync: { $set: next } }),
      ...plans.map((plan) => enqueueWrite(mergeTarget(items, plan), plan)),
      ...(wake ? [wake] : []),
    ];
    const results = await swellBatch(ctx.swell, writes);
    // An empty answer: the progress did not land because the run lost the job.
    if (!recordOf(results[0], 'the catalog sync progress')) return { next: 'stop', reason: 'A newer catalog sync took over' };
    results.slice(1).forEach((result, i) => recordOf(result, `the write to ${writes[i + 1].url}`));
    job = next;
  }
  return job.status === 'done' ? { next: 'done' } : { next: 'more' };
}

/** A run that failed says why on its job, unless a newer run owns it. */
export async function failCatalogSync(ctx: AppContext, runId: string, message: string): Promise<void> {
  const state = firstOf<SyncState>((await swellBatch(ctx.swell, [stateRead]))[0], 'the sync state');
  if (!state) return;
  const now = iso(ctx.now());
  await swellBatch(ctx.swell, [ownedStateWrite(state.id, 'full_sync', runId, { full_sync: { status: 'done', error: message, date_finished: now, date_progress: now } })]);
}
