import { connectionRead, type Connection } from '../connection/store';
import type { AppContext } from '../context';
import { listOf, recordOf, swellBatch, type BatchOp } from '../swell-batch';
import { iso } from '../time';
import { alarmRead, armWrite, ENQUEUE_DELAY_MS, type Alarm } from './alarm';

export type QueueKind = 'full' | 'light' | 'delete';

export interface QueueItem {
  id: string;
  product_id: string;
  kind: QueueKind;
  input_ids?: string[];
  done_input_ids?: string[];
  attempts?: number;
  last_error?: string | null;
  revision?: number;
  date_created?: string;
}

/** One product's pending work, from queue items or from the catalog sync. */
export interface WorkUnit {
  productId: string;
  kind: QueueKind;
  inputIds: string[];
  queueItemIds: string[];
  attempts: number;
  error?: string | null;
  /** Queue item id → the revision taken, to tell later edits apart. */
  revisions?: Record<string, number>;
  /** Inputs sent in earlier runs of this revision. */
  doneInputIds?: string[];
  /** Inputs sent OK in this run, on kept units. */
  progress?: string[];
  /** A part got a server error: the run counts as an attempt. Rate limits never do. */
  charge?: boolean;
  /** An update whose product is gone: what it lists and sent is deleted, and a kept one goes on as a delete. */
  gone?: boolean;
}

export const MAX_ATTEMPTS = 8;

const COLLECTION = '/queue-items';

/** A deleted product stays deleted; a full update covers a light one. */
export function mergeKind(a: QueueKind, b: QueueKind): QueueKind {
  if (a === 'delete' || b === 'delete') return 'delete';
  if (a === 'full' || b === 'full') return 'full';
  return 'light';
}

export interface QueuePlan {
  productId: string;
  kind: QueueKind;
  inputIds?: string[];
}

/**
 * The item a change merges into: the product's oldest item that is not a
 * delete. A delete never merges: it keeps its own item, which no other
 * writer's PUT can then turn into a lighter kind or rob of its offer ids
 * (they come from the deleted record and exist nowhere else).
 */
export function mergeTarget(items: QueueItem[], plan: QueuePlan): QueueItem | undefined {
  if (plan.kind === 'delete') return undefined;
  return items.find((item) => item.product_id === plan.productId && item.kind !== 'delete');
}

/** The write that queues a change: an update of `current`, or a new item. */
export function enqueueWrite(current: QueueItem | undefined, plan: QueuePlan): BatchOp {
  if (!current || plan.kind === 'delete') {
    return { method: 'post', url: COLLECTION, data: { product_id: plan.productId, kind: plan.kind, input_ids: plan.inputIds ?? [], attempts: 0, revision: 0 } };
  }
  return {
    method: 'put',
    url: `${COLLECTION}/${current.id}`,
    // An update merges arrays by position and never shortens them: lists are
    // replaced. The product goes along: a run may remove the item before this
    // write, which then creates it again (a PUT to a missing id does).
    data: {
      product_id: current.product_id,
      kind: mergeKind(current.kind, plan.kind),
      revision: (current.revision ?? 0) + 1,
      // The product changed: every offer is sent again. Offers sent for the old
      // revision stay known, so the courier deletes them if they vanished.
      input_ids: { $set: [...new Set([...(current.input_ids ?? []), ...(current.done_input_ids ?? []), ...(plan.inputIds ?? [])])] },
      done_input_ids: { $set: [] },
    },
  };
}

/**
 * Queues a product's change and makes sure the courier comes for it: one
 * read, one write. While the store is not connected nothing is queued (the
 * answer is false); the catalog sync after connecting again covers it.
 */
export async function queueChange(ctx: AppContext, plan: QueuePlan): Promise<boolean> {
  const answers = await swellBatch(ctx.swell, [connectionRead, productItemsRead([plan.productId]), alarmRead]);
  const connection = listOf<Connection>(answers[0], 'the connection')[0];
  if (connection?.status !== 'connected') return false;
  const current = mergeTarget(listOf<QueueItem>(answers[1], 'the queue'), plan);
  const wake = armWrite(listOf<Alarm>(answers[2], 'the alarm')[0] ?? null, ctx.now(), ENQUEUE_DELAY_MS);
  const writes = [enqueueWrite(current, plan), ...(wake ? [wake] : [])];
  const results = await swellBatch(ctx.swell, writes);
  results.forEach((result, i) => recordOf(result, `the write to ${writes[i].url}`));
  return true;
}

/** The oldest items, leaving out `exclude` (items this run took already). */
export function takeRead(limit: number, exclude: string[] = []): BatchOp {
  return { method: 'get', url: COLLECTION, data: { ...(exclude.length ? { where: { id: { $nin: exclude } } } : {}), sort: 'date_created asc', limit } };
}

/** The items again, to see which changed while the courier sent them. */
export const itemsRead = (ids: string[]): BatchOp => ({ method: 'get', url: COLLECTION, data: { where: { id: { $in: ids } }, limit: ids.length } });

/** The items of these products, oldest first. */
export const productItemsRead = (productIds: string[]): BatchOp => ({
  method: 'get',
  url: COLLECTION,
  data: { where: { product_id: { $in: productIds } }, sort: 'date_created asc', limit: 1000 },
});

export const itemRemoval = (id: string): BatchOp => ({ method: 'delete', url: `${COLLECTION}/${id}` });

/**
 * One unit per product. Several items merge: a delete wins, and every offer
 * any item lists or has sent stays known, so a delete reaches them all.
 */
export function unitsFromQueue(items: QueueItem[]): WorkUnit[] {
  const byProduct = new Map<string, WorkUnit>();
  for (const item of items) {
    const unit = byProduct.get(item.product_id);
    if (!unit) {
      byProduct.set(item.product_id, {
        productId: item.product_id,
        kind: item.kind,
        inputIds: [...new Set([...(item.input_ids ?? []), ...(item.done_input_ids ?? [])])],
        queueItemIds: [item.id],
        attempts: item.attempts ?? 0,
        revisions: { [item.id]: item.revision ?? 0 },
        doneInputIds: [...(item.done_input_ids ?? [])],
      });
      continue;
    }
    unit.kind = mergeKind(unit.kind, item.kind);
    unit.inputIds = [...new Set([...unit.inputIds, ...(item.input_ids ?? []), ...(item.done_input_ids ?? [])])];
    unit.queueItemIds.push(item.id);
    unit.attempts = Math.max(unit.attempts, item.attempts ?? 0);
    unit.revisions![item.id] = item.revision ?? 0;
    // Only progress every item agrees on: an item edited meanwhile has none.
    unit.doneInputIds = (unit.doneInputIds ?? []).filter((id) => (item.done_input_ids ?? []).includes(id));
  }
  return [...byProduct.values()];
}

/**
 * The writes that settle a delivery, given the taken items as they are now:
 * finished units' items go, except items edited since they were taken (those
 * carry a newer change and stay for the next run). A kept unit stays as one
 * item, merged with any edit made meanwhile; a charged one counts an attempt,
 * and after the last attempt it is dropped and the product says why.
 */
export function settleWrites(ctx: AppContext, done: WorkUnit[], kept: WorkUnit[], items: QueueItem[]): { writes: BatchOp[]; removed: string[] } {
  const current = new Map(items.map((item): [string, QueueItem] => [item.id, item]));
  const unchanged = (unit: WorkUnit, id: string) => {
    const item = current.get(id);
    return Boolean(item) && (item!.revision ?? 0) === (unit.revisions?.[id] ?? 0);
  };
  const removed: string[] = done.flatMap((unit) => unit.queueItemIds.filter((id) => unchanged(unit, id)));
  const writes: BatchOp[] = [];
  for (const unit of kept) {
    const ids = unit.queueItemIds.filter((id) => current.has(id));
    if (!ids.length) continue;
    const progressed = Boolean(unit.progress?.length);
    const attempts = progressed ? 0 : unit.charge ? unit.attempts + 1 : unit.attempts;
    if (attempts >= MAX_ATTEMPTS) {
      removed.push(...ids.filter((id) => unchanged(unit, id)));
      // A deleted product is gone: there is nothing to tell it.
      if (unit.kind === 'delete' || unit.gone) continue;
      writes.push({
        method: 'put',
        url: `/products/${unit.productId}`,
        data: { $app: { [ctx.appId]: { sync_state: 'error', sync_error: unit.error ?? 'Google did not accept the product', date_synced: iso(ctx.now()) } } },
      });
      continue;
    }
    if (unit.gone) {
      // Its done ids were upserts, so every run would delete them again from
      // the start. A new delete item takes over, done meaning deleted; no
      // other writer knows its id. The items it replaces go unless edited.
      const all = new Set(unit.inputIds);
      for (const id of ids) [...(current.get(id)!.input_ids ?? []), ...(current.get(id)!.done_input_ids ?? [])].forEach((inputId) => all.add(inputId));
      writes.push({
        method: 'post',
        url: COLLECTION,
        data: {
          product_id: unit.productId,
          kind: 'delete',
          input_ids: [...all],
          done_input_ids: [...new Set(unit.progress ?? [])],
          attempts,
          revision: 0,
          last_error: unit.error ?? null,
        },
      });
      removed.push(...ids.filter((id) => unchanged(unit, id)));
      continue;
    }
    // A delete's own item survives, as it was written; the items it covers go.
    const keep = ids.find((id) => current.get(id)!.kind === 'delete') ?? ids[0];
    const duplicates = ids.filter((id) => id !== keep);
    removed.push(...duplicates.filter((id) => unchanged(unit, id)));
    const item = current.get(keep)!;
    writes.push({
      method: 'put',
      url: `${COLLECTION}/${keep}`,
      // With its product, for the same reason as in enqueueWrite.
      data: {
        product_id: item.product_id,
        kind: mergeKind(item.kind, unit.kind),
        input_ids: { $set: [...new Set([...(item.input_ids ?? []), ...unit.inputIds])] },
        done_input_ids: {
          $set: unchanged(unit, keep)
            ? [...new Set([...(item.done_input_ids ?? []), ...(unit.doneInputIds ?? []), ...(unit.progress ?? [])])]
            : [...new Set(item.done_input_ids ?? [])],
        },
        attempts,
        last_error: unit.error ?? item.last_error ?? null,
      },
    });
  }
  writes.push(...removed.map(itemRemoval));
  return { writes, removed };
}
