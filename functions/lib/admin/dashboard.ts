import type { AppContext } from '../context';
import { connectionRead, type Connection, type ConnectionStatus } from '../connection/store';
import { marketsRead, type Market } from '../connection/markets';
import type { AccountReason } from '../status/account';
import type { StatusSummary } from '../status/refresh';
import { countOf, listOf, swellBatch, type BatchOp } from '../swell-batch';
import { takeRead } from '../sync/queue';
import { stateRead, type SyncState } from '../sync/state';

export interface DashboardView {
  connection: { status: ConnectionStatus; merchant_id: string | null; last_error: string | null };
  summary: StatusSummary | null;
  /** `error`: why the last run stopped before the end */
  refresh: { status: 'running' | 'done'; checked: number; date_started: string; date_finished: string | null; error: string | null } | null;
  full_sync: { status: 'running' | 'done'; done: number; total: number; date_started: string; date_finished: string | null; error: string | null } | null;
  queue: number;
  /** The quota's pause, while it lasts */
  paused_until: string | null;
  /** The courier's */
  last_error: string | null;
  markets: { country: string; language: string; currency: string }[];
  /** What Google waits for; empty when nothing is held */
  account: { reasons: AccountReason[]; merchant_url: string | null };
}

interface Snapshot {
  connection: Connection | null;
  state: SyncState | null;
  markets: Market[];
  queue: number;
}

const READS: BatchOp[] = [connectionRead, stateRead, marketsRead, takeRead(1)];

async function snapshot(ctx: AppContext): Promise<Snapshot> {
  const answers = await swellBatch(ctx.swell, READS);
  return {
    connection: listOf<Connection>(answers[0], 'the connection')[0] ?? null,
    state: listOf<SyncState>(answers[1], 'the sync state')[0] ?? null,
    markets: listOf<Market>(answers[2], 'the markets'),
    queue: countOf(answers[3]),
  };
}

function viewOf({ connection, state, markets, queue }: Snapshot, now: number): DashboardView {
  const refresh = state?.status_refresh;
  const sync = state?.full_sync;
  const until = state?.quota?.exhausted_until;
  return {
    connection: {
      status: connection?.status ?? 'disconnected',
      merchant_id: connection?.merchant_id ?? null,
      last_error: connection?.last_error ?? null,
    },
    summary: state?.summary ?? null,
    refresh: refresh
      ? { status: refresh.status, checked: refresh.checked, date_started: refresh.date_started, date_finished: refresh.date_finished ?? null, error: refresh.error ?? null }
      : null,
    full_sync: sync
      ? { status: sync.status, done: sync.done, total: sync.total, date_started: sync.date_started, date_finished: sync.date_finished ?? null, error: sync.error ?? null }
      : null,
    queue,
    paused_until: until && Date.parse(until) > now ? until : null,
    last_error: state?.last_error ?? null,
    markets: markets.map(({ country, language, currency }) => ({ country, language, currency })),
    account: {
      reasons: state?.account_check?.reasons ?? [],
      merchant_url: connection?.merchant_id ? `https://merchants.google.com/mc/overview?a=${encodeURIComponent(connection.merchant_id)}` : null,
    },
  };
}

export async function dashboardView(ctx: AppContext): Promise<DashboardView> {
  return viewOf(await snapshot(ctx), ctx.now());
}
