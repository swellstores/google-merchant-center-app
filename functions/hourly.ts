import { contextFrom } from './lib/context';
import { runHourly } from './lib/sync/hourly';

export const config: SwellConfig = {
  description: 'Start due status checks, and restart a sync or check whose run was lost',
  cron: { schedule: '0 * * * *' },
};

export default async function (req: SwellRequest) {
  await runHourly(contextFrom(req));
}
