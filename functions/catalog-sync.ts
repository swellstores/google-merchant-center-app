import { contextFrom } from './lib/context';
import { catalogStep, failCatalogSync, startCatalogSync } from './lib/sync/full-sync';
import { messageOf, runSteps, STEP_OPTIONS } from './lib/workflow';

export const config: SwellConfig = {
  kind: 'workflow',
  action: true,
  description: 'Queue every product to be sent to Google again',
};

/**
 * Sync all: the catalog goes into the queue page by page and the courier
 * sends it. Started by the Sync all action, by connecting, and with
 * `{ resume: true }` by the hourly check for a run that was lost.
 */
export default class CatalogSync {
  async run(req: SwellWorkflowRequest, step: SwellWorkflowStep) {
    const ctx = contextFrom(req);
    const runId = req.workflow.workflow_instance_id;
    const resume = (req.data as { resume?: unknown } | null)?.resume === true;
    await step.do('start', STEP_OPTIONS, () => startCatalogSync(ctx, runId, resume));
    try {
      return await runSteps(step, 'queue', () => catalogStep(ctx, runId));
    } catch (error) {
      await step.do('record the failure', () => failCatalogSync(ctx, runId, messageOf(error)).then(() => ({ recorded: true })));
      throw error;
    }
  }
}
