import type { AccountReason } from '../status/account';
import type { OrphanScanJob } from '../status/orphans';
import type { StatusRefreshJob, StatusSummary } from '../status/refresh';
import type { BatchOp } from '../swell-batch';
import { iso } from '../time';

/** What a job run by a workflow shares: the run that owns it, and when it last moved. */
export interface WorkflowJob {
  status: 'running' | 'done';
  /** The workflow run that works the job; a newer run takes it over and the older one stops */
  run_id?: string | null;
  date_started: string;
  /** When the run last wrote its progress: a running job that has not moved for long lost its run */
  date_progress?: string | null;
  date_finished?: string | null;
  /** Why the run stopped before the end */
  error?: string | null;
}

/** The catalog going into the queue, page by page: `done` products queued of `total`. */
export interface FullSyncJob extends WorkflowJob {
  cursor: string | null;
  total: number;
  done: number;
}

export interface QuotaInfo {
  minute_limit?: number | null;
  daily_limit?: number | null;
  date_checked?: string | null;
  exhausted_until?: string | null;
}

export interface AccountCheck {
  reasons: AccountReason[];
  date_checked: string;
}

export interface SyncState {
  id: string;
  /** Failed courier runs in a row */
  backoff?: number;
  last_error?: string | null;
  full_sync?: FullSyncJob | null;
  quota?: QuotaInfo | null;
  status_refresh?: StatusRefreshJob | null;
  orphan_scan?: OrphanScanJob | null;
  /** The last finished status refresh */
  summary?: StatusSummary | null;
  /** The account's requirements and issues, read when a status refresh finished */
  account_check?: AccountCheck | null;
}

const COLLECTION = '/sync-states';
const FIRST = { limit: 1, sort: 'date_created asc' };

export const stateRead: BatchOp = { method: 'get', url: COLLECTION, data: FIRST };
export const stateById = (id: string): BatchOp => ({ method: 'get', url: `${COLLECTION}/${id}` });

/** `{ $set: value }` → `value`: operators are for updates, a create takes plain values. */
const plain = (patch: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(patch).map(([key, value]) => [key, value && typeof value === 'object' && '$set' in value ? (value as { $set: unknown }).$set : value]),
  );

/**
 * A patch of the state, creating the record when there is none yet. Objects
 * (`full_sync`, `quota`) are replaced whole with `{ $set: … }` so cleared
 * fields really clear.
 */
export function stateWrite(id: string | null | undefined, patch: Record<string, unknown>): BatchOp {
  if (id) return { method: 'put', url: `${COLLECTION}/${id}`, data: patch };
  return { method: 'post', url: COLLECTION, data: { backoff: 0, ...plain(patch) } };
}

/**
 * A patch of a job's state that lands only while `runId` still owns the job:
 * Swell answers empty, and writes nothing, once a newer run took it over or a
 * disconnect cleared it.
 */
export const ownedStateWrite = (id: string, job: 'full_sync' | 'status_refresh', runId: string, patch: Record<string, unknown>): BatchOp => ({
  method: 'put',
  url: `${COLLECTION}/${id}`,
  data: { where: { [`${job}.run_id`]: runId }, ...patch },
});

/** A catalog sync from the first product, owned by `runId`; the first page fills in `total`. */
export const newFullSyncJob = (now: number, runId: string | null = null): FullSyncJob => ({
  status: 'running',
  run_id: runId,
  cursor: null,
  total: 0,
  done: 0,
  date_started: iso(now),
  date_progress: iso(now),
  date_finished: null,
  error: null,
});
