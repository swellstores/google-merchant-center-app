import { ensureDataSources, marketsRead, type Market } from '../connection/markets';
import { connectionRead, connectionWrite, type Connection } from '../connection/store';
import { accessTokenFor, brokenPatch } from '../connection/token';
import { measured, type AppContext } from '../context';
import { GoogleApiError } from '../google/http';
import type { OfferDefaults } from '../mapping/offers';
import type { SwellProduct } from '../mapping/types';
import { countOf, listOf, Outbox, recordOf, SWELL_WAVE, swellBatch } from '../swell-batch';
import { Budget, iso, nextNoonUtc } from '../time';
import { alarmRead, alarmWrite, type Alarm } from './alarm';
import { deliver, PASS_PRODUCTS, productIdsOf, productsOf, productsRead, type DeliveryEnv } from './deliver';
import { quotaDue, readQuota } from './quota';
import { itemsRead, settleWrites, takeRead, unitsFromQueue, type QueueItem, type WorkUnit } from './queue';
import { stateRead, stateWrite, type SyncState } from './state';

export { PASS_PRODUCTS };

/** The whole run, its end included: the gates leave room for it. Functions are cut off at 10 s. */
export const COURIER_BUDGET_MS = 8000;
/**
 * The pause between runs while the queue has work. The platform runs them one
 * at a time; the pause keeps the next run's time in the future by the time
 * Swell takes the run's last write. A time that has already come continues
 * the write's chain of events, and a chain stops after 10 events of a record.
 */
export const NEXT_RUN_MS = 10_000;
/** The back-off step after Google failed: 30 s after the first failure, doubling with every failure in a row. */
export const BACKOFF_MS = 15_000;
export const MAX_BACKOFF_MS = 15 * 60_000;

// Shop-wide defaults have no settings yet.
const DEFAULTS: OfferDefaults = { condition: 'new' };

export interface CourierOutcome {
  next: 'idle' | 'soon' | 'later' | 'paused';
  sent: number;
}

/** Keeps sends under Google's per-minute limit. */
export function pacedDelay(sentOps: number, minuteLimit?: number | null): number {
  if (!minuteLimit) return NEXT_RUN_MS;
  return Math.max(NEXT_RUN_MS, Math.ceil((sentOps / minuteLimit) * 60_000));
}

/** What a working run knows. */
interface Run {
  ctx: AppContext;
  budget: Budget;
  outbox: Outbox;
  connection: Connection;
  state: SyncState | null;
  quota: SyncState['quota'];
  quotaChanged: boolean;
  alarm: Alarm | null;
  markets: Market[];
  /** The queue head the start read took */
  queue: QueueItem[];
  /** Items behind the head */
  waiting: number;
}

interface WorkResult {
  sent: number;
  failure?: GoogleApiError;
  queueMore: boolean;
}

/** Everything a run decides on, in one round trip. */
async function readStart(ctx: AppContext) {
  const answers = await swellBatch(ctx.swell, [connectionRead, stateRead, alarmRead, marketsRead, takeRead(PASS_PRODUCTS)]);
  const queue = listOf<QueueItem>(answers[4], 'the queue');
  return {
    connection: listOf<Connection>(answers[0], 'the connection')[0] ?? null,
    state: listOf<SyncState>(answers[1], 'the sync state')[0] ?? null,
    alarm: listOf<Alarm>(answers[2], 'the alarm')[0] ?? null,
    markets: listOf<Market>(answers[3], 'the markets'),
    queue,
    waiting: countOf(answers[4]) - queue.length,
  };
}

/** A store too slow for a pass is worth a line in the function log. */
const reportSlow = (budget: Budget) =>
  console.warn(`Courier: no time for a pass (Swell ${budget.swellMs} ms per round trip, Google ${budget.googleMs} ms per call)`);

/** A token, the quota for pacing, and a data source for every market. `activate` normally leaves nothing to do. */
async function prepare(run: Run): Promise<{ token: string; markets: Market[] }> {
  const { ctx, connection, outbox } = run;
  const token = await accessTokenFor(ctx, connection, (patch) => outbox.add(connectionWrite(connection.id, patch)));
  if (quotaDue(run.quota, ctx.now())) {
    run.quota = await readQuota(ctx, token, connection.merchant_id!, run.quota);
    run.quotaChanged = true;
  }
  return { token, markets: await ensureDataSources(ctx, token, connection.merchant_id!, run.markets) };
}

/**
 * The queue, oldest first. A pass reads its products (with the writes that
 * wait), sends them, then writes the results with the reads that settle the
 * pass and, when they fit in the same server wave, the next items.
 */
async function work(run: Run): Promise<WorkResult> {
  const { ctx, connection, budget, outbox } = run;
  let sent = 0;
  let failure: GoogleApiError | undefined;
  let passes = 0;

  const { token, markets } = await prepare(run);
  const env: DeliveryEnv = { ctx, accountId: connection.merchant_id!, token, markets, defaults: DEFAULTS, budget, outbox };
  /** A pass needs its remaining Swell round trips, the run's end included, and a Google call. */
  const gate = (trips: number) => {
    if (budget.allows(trips)) return true;
    if (!passes) reportSlow(budget);
    return false;
  };

  let items = run.queue;
  let waiting = run.waiting;
  let left = false;
  const taken: string[] = [];
  while (items.length && gate(3)) {
    const units: WorkUnit[] = unitsFromQueue(items);
    const ids = items.map((item) => item.id);
    const wanted = productIdsOf(units);
    // Deleted products need no read.
    const products: Map<string, SwellProduct> = wanted.length ? productsOf((await outbox.send([productsRead(wanted)]))[0]) : new Map();
    taken.push(...ids);
    items = [];
    passes++;
    const report = await deliver(env, units, products);
    sent += report.sentOps;
    failure = report.failure;
    // Nothing went out: no round trip, and the items stay for the next run.
    if (report.untouched.length === units.length) {
      left = true;
      break;
    }
    const next = waiting > 0 && outbox.size + 2 <= SWELL_WAVE;
    const answers = await outbox.send([itemsRead(ids), ...(next ? [takeRead(PASS_PRODUCTS, taken)] : [])]);
    const settled = settleWrites(ctx, report.done, report.kept, listOf<QueueItem>(answers[0], 'the taken queue items'));
    outbox.add(...settled.writes);
    left ||= settled.removed.length < ids.length;
    // Kept units wait for the next run: no retries in the same run.
    if (failure || report.kept.length || report.untouched.length || !waiting) break;
    // The next items did not fit in that wave: they come with the settling
    // writes, when a pass with its own product read still fits.
    if (!next && !gate(4)) break;
    const take = next ? answers[1] : (await outbox.send([takeRead(PASS_PRODUCTS, taken)]))[0];
    items = listOf<QueueItem>(take, 'the queue');
    waiting = countOf(take) - items.length;
  }
  return { sent, failure, queueMore: left || items.length > 0 || waiting > 0 };
}

/** The state fields that differ from `state`, so an unchanged state costs no write. */
function changed(state: SyncState | null, patch: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(patch).filter(([key, value]) => {
      if (value && typeof value === 'object') return true;
      const stored = (state as unknown as Record<string, unknown> | null)?.[key] ?? null;
      return stored !== value && !(key === 'backoff' && !stored && !value);
    }),
  );
}

/** The run's last round trip: the state, the next alarm and whatever still waits, in one batch. */
async function finish(run: Run, result: WorkResult): Promise<CourierOutcome> {
  const { ctx, state, outbox } = run;
  const { sent, failure, queueMore } = result;
  const patch: Record<string, unknown> = {};
  if (run.quotaChanged) patch.quota = { $set: run.quota };
  const end = ctx.now();

  let at: number | null;
  let outcome: CourierOutcome;
  if (failure?.kind === 'auth') {
    patch.last_error = failure.message;
    outbox.add(connectionWrite(run.connection.id, brokenPatch(failure.message)));
    at = null;
    outcome = { next: 'idle', sent };
  } else if (failure?.kind === 'daily_quota') {
    at = nextNoonUtc(end);
    Object.assign(patch, { quota: { $set: { ...run.quota, exhausted_until: iso(at) } }, last_error: failure.message });
    outcome = { next: 'paused', sent };
  } else if (failure) {
    const backoff = (state?.backoff ?? 0) + 1;
    at = end + Math.min(BACKOFF_MS * 2 ** backoff, MAX_BACKOFF_MS);
    Object.assign(patch, { backoff, last_error: failure.message });
    outcome = { next: 'later', sent };
  } else if (queueMore) {
    at = end + pacedDelay(sent, run.quota?.minute_limit);
    Object.assign(patch, { backoff: 0, last_error: null });
    outcome = { next: 'soon', sent };
  } else {
    at = null;
    Object.assign(patch, { backoff: 0, last_error: null });
    outcome = { next: 'idle', sent };
  }

  const alarm = alarmWrite(run.alarm, at);
  if (alarm) outbox.add(alarm);
  const stateDelta = changed(state, patch);
  const ending = Object.keys(stateDelta).length ? [stateWrite(state?.id, stateDelta)] : [];
  const answers = await outbox.send(ending);
  // A refused state write fails the run; the platform retries it.
  if (ending.length) recordOf(answers[0], 'the run’s end');
  return outcome;
}

/** Nothing to send: the alarm goes and a back-off or error left from earlier clears. */
async function settleIdle(ctx: AppContext, state: SyncState | null, alarm: Alarm | null): Promise<CourierOutcome> {
  const writes = [];
  const reset = changed(state, { backoff: 0, last_error: null });
  if (state && Object.keys(reset).length) writes.push(stateWrite(state.id, reset));
  const clear = alarmWrite(alarm, null);
  if (clear) writes.push(clear);
  if (writes.length) await swellBatch(ctx.swell, writes);
  return { next: 'idle', sent: 0 };
}

/**
 * One courier run: sends the queue to Google within an 8 s budget and ends by
 * setting the alarm for the next run, or clearing it when the queue is empty.
 * The platform runs the courier one run at a time (all its runs belong to the
 * one alarm record), so a run needs no lock. Reads everything in one round
 * trip and starts a pass only with time for its round trips at the slowest
 * measured.
 */
export async function runCourier(appCtx: AppContext): Promise<CourierOutcome> {
  const budget = new Budget(appCtx.now, COURIER_BUDGET_MS);
  const ctx = measured(appCtx, budget);
  const start = await readStart(ctx);
  const { connection, state, alarm } = start;
  if (connection?.status !== 'connected' || !connection.merchant_id || !start.queue.length) return settleIdle(ctx, state, alarm);

  // Google's daily limit is spent: the run comes back when it resets.
  const until = Date.parse(state?.quota?.exhausted_until ?? '');
  if (until > ctx.now()) {
    const move = alarmWrite(alarm, until);
    if (move) await swellBatch(ctx.swell, [move]);
    return { next: 'paused', sent: 0 };
  }

  const run: Run = {
    ctx,
    budget,
    outbox: new Outbox(ctx.swell),
    connection,
    state,
    quota: state?.quota,
    quotaChanged: false,
    alarm,
    markets: start.markets,
    queue: start.queue,
    waiting: start.waiting,
  };
  let result: WorkResult;
  try {
    result = await work(run);
  } catch (error) {
    if (!(error instanceof GoogleApiError)) return rearmAndThrow(run, error);
    result = { sent: 0, failure: error, queueMore: true };
  }
  return finish(run, result);
}

/** An unexpected error: the courier comes back after a back-off, then the error goes on to the log. */
async function rearmAndThrow(run: Run, error: unknown): Promise<never> {
  const rearm = alarmWrite(run.alarm, run.ctx.now() + BACKOFF_MS);
  await run.outbox.send(rearm ? [rearm] : []).catch(() => undefined);
  throw error;
}
