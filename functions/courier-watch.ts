import { contextFrom } from './lib/context';
import { wakeStalled } from './lib/sync/hourly';

export const config: SwellConfig = {
  description: 'Wake the courier for products that wait in the queue with no run coming',
  cron: { schedule: '* * * * *' },
};

export default async function (req: SwellRequest) {
  await wakeStalled(contextFrom(req));
}
