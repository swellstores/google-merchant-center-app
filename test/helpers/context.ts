import type { AppContext, SwellClient, WorkflowName } from '../../functions/lib/context';

export const APP_ID = 'google_merchant_center';
export const NOW = Date.UTC(2026, 9, 15, 10, 0, 0);

export const fixedClock = (at = NOW) => () => at;

/** A clock that moves forward on every read, to run budgets out. */
export function steppingClock(start = NOW, stepMs = 1000) {
  let t = start - stepMs;
  return () => (t += stepMs);
}

const unexpectedFetch = (async (input: RequestInfo | URL) => {
  throw new Error(`unexpected fetch ${String(input)}`);
}) as typeof fetch;

export function testContext(swell: SwellClient, fetchFn: typeof fetch = unexpectedFetch, now = fixedClock()): AppContext {
  return { swell, appId: APP_ID, storeUrl: 'https://test-store.swell.store', fetch: fetchFn, now };
}

/** The context with `startWorkflow`, which records the workflows a function starts. */
export function withWorkflows(ctx: AppContext) {
  const started: { name: WorkflowName; params?: object }[] = [];
  const startWorkflow = async (name: WorkflowName, params?: object) => {
    started.push(params === undefined ? { name } : { name, params });
    return { id: `run-${started.length}` };
  };
  return { started, ctx: { ...ctx, startWorkflow } };
}

const TOKEN_URL = 'https://oauth2.googleapis.com/token';

/**
 * Swell and Google that take the given time per round trip (a token call
 * `tokenMs`, when given), on a clock that moves only then: a run's fake
 * duration is its round trips. A `/:batch` costs a round trip per 10
 * operations (the server runs 10 at a time), and calls made at the same time
 * overlap, as concurrent requests do.
 */
export function slowServices(swell: SwellClient, fetchFn: typeof fetch, latency: { swellMs: number; googleMs: number; tokenMs?: number }, start = NOW) {
  let t = start;
  const after =
    <A extends unknown[], R>(ms: number, call: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      const end = t + ms;
      const result = await call(...args);
      t = Math.max(t, end);
      return result;
    };
  return {
    now: () => t,
    swell: {
      get: after(latency.swellMs, (url: string, query?: object) => swell.get(url, query)),
      post: (url: string, data: object) => {
        const waves = url === '/:batch' && Array.isArray(data) ? Math.max(1, Math.ceil(data.length / 10)) : 1;
        return after(latency.swellMs * waves, (u: string, d: object) => swell.post(u, d))(url, data);
      },
      put: after(latency.swellMs, (url: string, data: object) => swell.put(url, data)),
      delete: after(latency.swellMs, (url: string, data?: object) => swell.delete(url, data)),
    } satisfies SwellClient,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
      const ms = latency.tokenMs !== undefined && String(input) === TOKEN_URL ? latency.tokenMs : latency.googleMs;
      return after(ms, (i: RequestInfo | URL, n?: RequestInit) => fetchFn(i, n))(input, init);
    }) as typeof fetch,
  };
}
