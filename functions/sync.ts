import { dashboardView } from './lib/admin/dashboard';
import { requireAdmin } from './lib/admin';
import { contextFrom } from './lib/context';

export const config: SwellConfig = {
  description: 'Sync progress and statuses, for the SyncDashboard component',
  route: { methods: ['get'], cache: { timeout: 0 } },
};

export async function get(req: SwellRequest) {
  requireAdmin(req);
  return dashboardView(contextFrom(req));
}
