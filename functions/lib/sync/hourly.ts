import { connectionRead, type Connection } from '../connection/store';
import type { AppContext, WorkflowName } from '../context';
import { refreshDue } from '../status/schedule';
import { countOf, listOf, swellBatch } from '../swell-batch';
import { alarmRead, alarmWrite, type Alarm } from './alarm';
import { takeRead } from './queue';
import { stateRead, type SyncState, type WorkflowJob } from './state';

/** A running job whose run has not written for this long past when it meant to lost that run. */
export const LOST_MS = 60 * 60_000;
/**
 * A queue whose alarm rang this long ago lost its courier run: a run takes at
 * most 10 s and sets the next time before it ends.
 */
export const STALLED_MS = 60_000;

/** A running job no run owns, or whose run stopped writing: it never started, the platform lost it, or the merchant canceled it. */
export function lost(job: WorkflowJob | null | undefined, now: number): boolean {
  if (job?.status !== 'running') return false;
  if (!job.run_id) return true;
  const progress = Date.parse(job.date_progress ?? job.date_started);
  return Number.isNaN(progress) || now > progress + LOST_MS;
}

/**
 * The hourly safety net for jobs: starts a status refresh when one is due,
 * and takes over a job whose run was lost. One read, no write.
 */
export async function runHourly(ctx: AppContext): Promise<WorkflowName[]> {
  const answers = await swellBatch(ctx.swell, [connectionRead, stateRead]);
  if (listOf<Connection>(answers[0], 'the connection')[0]?.status !== 'connected') return [];
  const state = listOf<SyncState>(answers[1], 'the sync state')[0] ?? null;
  const now = ctx.now();
  const started: WorkflowName[] = [];
  const start = async (name: WorkflowName, params?: object) => {
    if (!ctx.startWorkflow) throw new Error('Workflows cannot be started here');
    await ctx.startWorkflow(name, params);
    started.push(name);
  };
  if (lost(state?.full_sync, now)) await start('catalog-sync', { resume: true });
  if (refreshDue(state, now) || lost(state?.status_refresh, now)) await start('status-refresh');
  return started;
}

/**
 * The courier's safety net, every minute: wakes it for a queue no run is
 * coming for. The courier sets its next run itself, and Swell sometimes drops
 * that run. One read; one write only for a stalled queue.
 */
export async function wakeStalled(ctx: AppContext): Promise<boolean> {
  const answers = await swellBatch(ctx.swell, [connectionRead, stateRead, alarmRead, takeRead(1)]);
  if (listOf<Connection>(answers[0], 'the connection')[0]?.status !== 'connected' || countOf(answers[3]) === 0) return false;
  const state = listOf<SyncState>(answers[1], 'the sync state')[0] ?? null;
  const alarm = listOf<Alarm>(answers[2], 'the alarm')[0] ?? null;
  const now = ctx.now();
  const wake = alarm?.wake_at ? Date.parse(alarm.wake_at) : null;
  if (wake !== null && wake >= now - STALLED_MS) return false;
  const paused = Date.parse(state?.quota?.exhausted_until ?? '');
  const write = alarmWrite(alarm, paused > now ? paused : now);
  if (!write) return false;
  await swellBatch(ctx.swell, [write]);
  return true;
}
