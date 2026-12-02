import { contextFrom } from './lib/context';
import { failStatusRefresh, refreshStep, startStatusRefresh } from './lib/status/refresh-run';
import { messageOf, runSteps, STEP_OPTIONS } from './lib/workflow';

export const config: SwellConfig = {
  kind: 'workflow',
  action: true,
  description: 'Read every product’s status and the account’s issues from Google',
};

/**
 * Refresh statuses: every product's status from Google, then the account's
 * requirements and the summary, then offers left in Google when that scan is
 * due. Started by the Refresh statuses action and by the hourly check.
 */
export default class StatusRefresh {
  async run(req: SwellWorkflowRequest, step: SwellWorkflowStep) {
    const ctx = contextFrom(req);
    const runId = req.workflow.workflow_instance_id;
    await step.do('start', STEP_OPTIONS, () => startStatusRefresh(ctx, runId));
    try {
      return await runSteps(step, 'check', (failures) => refreshStep(ctx, runId, failures));
    } catch (error) {
      await step.do('record the failure', () => failStatusRefresh(ctx, runId, messageOf(error)).then(() => ({ recorded: true })));
      throw error;
    }
  }
}
