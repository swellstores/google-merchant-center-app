import { marketsRead, type Market } from '../connection/markets';
import { connectionRead, connectionWrite, type Connection } from '../connection/store';
import { accessTokenFor, brokenPatch } from '../connection/token';
import { AppError, measured, type AppContext } from '../context';
import { GoogleApiError, googleCall } from '../google/http';
import { listAccountIssues, listPrograms } from '../google/merchant';
import { listOf, Outbox, recordOf, swellBatch } from '../swell-batch';
import { alarmRead, armWrite, ENQUEUE_DELAY_MS, type Alarm } from '../sync/alarm';
import type { DeliveryEnv } from '../sync/deliver';
import { ownedStateWrite, stateRead, stateWrite, type AccountCheck, type SyncState } from '../sync/state';
import { Budget, iso, nextNoonUtc } from '../time';
import { backoffUntil, MAX_FAILURES, type StepOutcome } from '../workflow';
import { accountReasons } from './account';
import { newOrphanScanJob, orphanScanPass, type OrphanScanJob } from './orphans';
import { newStatusRefreshJob, statusRefreshPass, summaryOf, type StatusRefreshJob } from './refresh';
import { orphanScanDue } from './schedule';

/** A step checks statuses while this much of its time is left; Google's reads and Swell's writes are timed into it. */
export const REFRESH_STEP_MS = 30_000;

const firstOf = <T>(answer: unknown, what: string): T | null => listOf<T>(answer, what)[0] ?? null;
const running = <J extends { status: 'running' | 'done' }>(job: J | null | undefined): job is J => job?.status === 'running';

/**
 * The run takes the status refresh from the first product, and the orphan
 * scan comes along when it is due. Taking it over is what stops an older run,
 * at its next step.
 */
export async function startStatusRefresh(ctx: AppContext, runId: string): Promise<StatusRefreshJob> {
  const answers = await swellBatch(ctx.swell, [connectionRead, stateRead]);
  if (firstOf<Connection>(answers[0], 'the connection')?.status !== 'connected') {
    throw new AppError('not_connected', 'Google Merchant Center is not connected. Connect it in the Connection section first.', 409);
  }
  const state = firstOf<SyncState>(answers[1], 'the sync state');
  const now = ctx.now();
  const job = newStatusRefreshJob(now, runId);
  const patch = { status_refresh: { $set: job }, ...(orphanScanDue(state?.orphan_scan, now) ? { orphan_scan: { $set: newOrphanScanJob(now) } } : {}) };
  const [saved] = await swellBatch(ctx.swell, [stateWrite(state?.id, patch)]);
  recordOf(saved, 'the status refresh');
  return job;
}

/** The account's requirements and issues in the store's markets. Any failure, a refused key included, leaves the stored ones. */
async function readAccount(env: DeliveryEnv): Promise<AccountCheck | undefined> {
  const [programs, issues] = await Promise.allSettled([
    googleCall(env.ctx.fetch, env.token, listPrograms(env.accountId)),
    googleCall(env.ctx.fetch, env.token, listAccountIssues(env.accountId)),
  ]);
  if (programs.status === 'fulfilled' && issues.status === 'fulfilled') {
    return { reasons: accountReasons(programs.value, issues.value, env.markets.map((m) => m.country)), date_checked: iso(env.ctx.now()) };
  }
  const { reason } = [programs, issues].find((call) => call.status === 'rejected') as PromiseRejectedResult;
  console.warn(`Account check failed: ${reason instanceof Error ? reason.message : String(reason)} (${reason instanceof GoogleApiError ? reason.kind : 'unknown'})`);
  return undefined;
}

/**
 * One step of the status refresh: pages of products while the step has time,
 * then, by the step that finishes it, the account check and the summary, then
 * the orphan scan when it is due. Products to send again and offers left in
 * Google go into the queue, and the courier is armed for them. The progress
 * lands only while the run still owns the job.
 */
export async function refreshStep(appCtx: AppContext, runId: string, failures: number): Promise<StepOutcome> {
  const budget = new Budget(appCtx.now, REFRESH_STEP_MS);
  const ctx = measured(appCtx, budget);
  const answers = await swellBatch(ctx.swell, [connectionRead, marketsRead, stateRead, alarmRead]);
  const connection = firstOf<Connection>(answers[0], 'the connection');
  if (connection?.status !== 'connected' || !connection.merchant_id) return { next: 'stop', reason: 'Google Merchant Center was disconnected' };
  const state = firstOf<SyncState>(answers[2], 'the sync state');
  const stored = state?.status_refresh;
  if (!state || !stored || stored.run_id !== runId) return { next: 'stop', reason: 'A newer status refresh took over' };
  const markets = listOf<Market>(answers[1], 'the markets').filter((market) => market.data_source);
  const alarm = firstOf<Alarm>(answers[3], 'the alarm');

  const outbox = new Outbox(ctx.swell);
  let refresh: StatusRefreshJob = stored;
  let scan: OrphanScanJob | null | undefined = state.orphan_scan;
  let account: AccountCheck | undefined;
  let failure: GoogleApiError | undefined;
  try {
    const token = await accessTokenFor(ctx, connection, (patch) => outbox.add(connectionWrite(connection.id, patch)));
    const env: DeliveryEnv = { ctx, accountId: connection.merchant_id, token, markets, defaults: { condition: 'new' }, budget, outbox };
    while (!failure && running(refresh) && budget.allows(3)) {
      const pass = await statusRefreshPass(env, refresh);
      failure = pass.failure;
      refresh = pass.job;
      if (!pass.progressed) break;
    }
    if (running(stored) && refresh.status === 'done') account = await readAccount(env);
    while (!failure && !running(refresh) && running(scan) && budget.allows(3)) {
      const pass = await orphanScanPass(env, scan);
      failure = pass.failure;
      scan = pass.job;
      if (!pass.progressed) break;
    }
  } catch (error) {
    if (!(error instanceof GoogleApiError)) throw error;
    failure = error;
  }

  const now = ctx.now();
  let outcome: StepOutcome;
  if (failure?.kind === 'auth') {
    outbox.add(connectionWrite(connection.id, brokenPatch(failure.message)));
    outcome = { next: 'stop', reason: failure.message };
  } else if (failure?.kind === 'daily_quota') {
    outcome = { next: 'wait', until: iso(nextNoonUtc(now)), failed: false };
  } else if (failure && failures + 1 >= MAX_FAILURES) {
    refresh = { ...refresh, status: 'done', error: failure.message, date_finished: iso(now) };
    outcome = { next: 'stop', reason: failure.message };
  } else if (failure) {
    outcome = { next: 'wait', until: backoffUntil(now, failures), failed: true };
  } else {
    outcome = running(refresh) || running(scan) ? { next: 'more' } : { next: 'done' };
  }

  // While it waits, the run means to write again when the wait ends: the hourly check counts from there.
  const progress = outcome.next === 'wait' ? outcome.until : iso(now);
  const patch: Record<string, unknown> = { status_refresh: { $set: { ...refresh, date_progress: progress } } };
  if (scan !== state.orphan_scan) patch.orphan_scan = { $set: scan };
  if (running(stored) && refresh.status === 'done' && !refresh.error) {
    patch.summary = { $set: summaryOf(refresh) };
    if (account) patch.account_check = { $set: account };
  }
  const queued = refresh.requeued > stored.requeued || (scan?.found ?? 0) > (state.orphan_scan?.found ?? 0);
  const wake = queued ? armWrite(alarm, now, ENQUEUE_DELAY_MS) : null;
  if (wake) outbox.add(wake);
  const [saved] = await outbox.send([ownedStateWrite(state.id, 'status_refresh', runId, patch)]);
  // An empty answer: a newer run or a disconnect took the job while this step worked.
  if (!recordOf(saved, 'the status refresh progress')) return { next: 'stop', reason: 'A newer status refresh took over' };
  return outcome;
}

/** A run that failed says why on its job, unless a newer run owns it. */
export async function failStatusRefresh(ctx: AppContext, runId: string, message: string): Promise<void> {
  const state = firstOf<SyncState>((await swellBatch(ctx.swell, [stateRead]))[0], 'the sync state');
  if (!state) return;
  const now = iso(ctx.now());
  await swellBatch(ctx.swell, [ownedStateWrite(state.id, 'status_refresh', runId, { status_refresh: { status: 'done', error: message, date_finished: now, date_progress: now } })]);
}
