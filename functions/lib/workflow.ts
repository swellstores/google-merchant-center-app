import { iso } from './time';

/** What a step of a job tells the workflow to do next. */
export type StepOutcome =
  | { next: 'more' }
  /** Sleep until `until`; `failed` counts towards giving up (a back-off), the daily quota's pause does not */
  | { next: 'wait'; until: string; failed: boolean }
  | { next: 'done' }
  /** The run lost the job (a newer run, a disconnect) or Google refused the key */
  | { next: 'stop'; reason: string };

export type FinalOutcome = Extract<StepOutcome, { next: 'done' | 'stop' }>;

/** Each step is a unit Swell retries on its own; a step's budget leaves it far inside the timeout. */
export const STEP_OPTIONS: SwellWorkflowStepOptions = {
  retries: { limit: 3, delay: '30 seconds', backoff: 'exponential' },
  timeout: '2 minutes',
};

export const BACKOFF_MS = 30_000;
export const MAX_BACKOFF_MS = 15 * 60_000;
/** Failed steps in a row after which a job gives up and says why. */
export const MAX_FAILURES = 8;

/** When a job tries again after `failures` failed steps in a row. */
export const backoffUntil = (now: number, failures: number) => iso(now + Math.min(BACKOFF_MS * 2 ** failures, MAX_BACKOFF_MS));

/**
 * Runs `work` as numbered steps until it is done or stops, sleeping where it
 * asks. Only step results decide what happens, so a replay takes the same path.
 */
export async function runSteps(step: SwellWorkflowStep, label: string, work: (failures: number) => Promise<StepOutcome>): Promise<FinalOutcome> {
  let failures = 0;
  for (let n = 1; ; n++) {
    const outcome = await step.do(`${label} ${n}`, STEP_OPTIONS, () => work(failures));
    if (outcome.next === 'done' || outcome.next === 'stop') return outcome;
    if (outcome.next === 'wait') {
      failures = outcome.failed ? failures + 1 : 0;
      await step.sleepUntil(`${label} ${n}: wait`, outcome.until);
    } else {
      failures = 0;
    }
  }
}

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
