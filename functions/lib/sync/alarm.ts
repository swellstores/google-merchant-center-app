import type { BatchOp } from '../swell-batch';
import { iso } from '../time';

export interface Alarm {
  id: string;
  wake_at?: string | null;
}

/** A change waits this long, so a burst of edits goes out in one run. */
export const ENQUEUE_DELAY_MS = 15_000;

const COLLECTION = '/alarms';
const FIRST = { limit: 1, sort: 'date_created asc' };

export const alarmRead: BatchOp = { method: 'get', url: COLLECTION, data: FIRST };

/**
 * The write that moves the alarm to `at` (`null`: nothing to do), creating the
 * record when there is none. The courier keeps one pending run, at `wake_at`:
 * a new time moves it and `null` cancels it.
 */
export function alarmWrite(alarm: Alarm | null, at: number | null): BatchOp | null {
  const wakeAt = at === null ? null : iso(at);
  if ((alarm?.wake_at ?? null) === wakeAt) return null;
  return alarm ? { method: 'put', url: `${COLLECTION}/${alarm.id}`, data: { wake_at: wakeAt } } : { method: 'post', url: COLLECTION, data: { wake_at: wakeAt } };
}

/** An alarm due this soon may bring a run that reads the queue before a change the caller is writing. */
export const ARM_MARGIN_MS = 2000;

/**
 * The write that makes sure the courier comes for a change, or null. A run
 * already set for later is kept, a back-off or the daily-quota pause
 * included: it takes every item queued by then. An alarm that is clear, past
 * or about to ring moves to `delayMs` from now.
 */
export function armWrite(alarm: Alarm | null, now: number, delayMs: number): BatchOp | null {
  const current = alarm?.wake_at ? Date.parse(alarm.wake_at) : null;
  if (current !== null && current > now + ARM_MARGIN_MS) return null;
  return alarmWrite(alarm, now + delayMs);
}
