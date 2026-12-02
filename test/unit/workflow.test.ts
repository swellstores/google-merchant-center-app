import { describe, expect, it } from 'vitest';
import { runSteps, STEP_OPTIONS, type StepOutcome } from '../../functions/lib/workflow';

/** A step runner that records what the workflow asks for, the way the platform would run it. */
function recorder() {
  const calls: string[] = [];
  const step = {
    do: async (name: string, ...rest: unknown[]) => {
      const fn = rest.at(-1) as () => Promise<unknown>;
      calls.push(`do ${name}${rest.length === 2 && rest[0] === STEP_OPTIONS ? '' : ' (no options)'}`);
      return fn();
    },
    sleep: async (name: string) => void calls.push(`sleep ${name}`),
    sleepUntil: async (name: string, until: unknown) => void calls.push(`sleep ${name} until ${String(until)}`),
  } as unknown as SwellWorkflowStep;
  return { step, calls };
}

describe('runSteps', () => {
  it('runs numbered steps until one is done, sleeping where they ask, and counts failures in a row', async () => {
    const outcomes: StepOutcome[] = [
      { next: 'more' },
      { next: 'wait', until: 'T1', failed: true },
      { next: 'wait', until: 'T2', failed: true },
      { next: 'wait', until: 'T3', failed: false },
      { next: 'more' },
      { next: 'done' },
    ];
    const seen: number[] = [];
    const { step, calls } = recorder();
    const result = await runSteps(step, 'check', async (failures) => {
      seen.push(failures);
      return outcomes.shift()!;
    });
    expect(result).toEqual({ next: 'done' });
    expect(seen).toEqual([0, 0, 1, 2, 0, 0]);
    expect(calls).toEqual([
      'do check 1',
      'do check 2',
      'sleep check 2: wait until T1',
      'do check 3',
      'sleep check 3: wait until T2',
      'do check 4',
      'sleep check 4: wait until T3',
      'do check 5',
      'do check 6',
    ]);
  });

  it('ends at a step that stops', async () => {
    const { step } = recorder();
    expect(await runSteps(step, 'queue', async () => ({ next: 'stop', reason: 'A newer catalog sync took over' }))).toEqual({
      next: 'stop',
      reason: 'A newer catalog sync took over',
    });
  });
});
