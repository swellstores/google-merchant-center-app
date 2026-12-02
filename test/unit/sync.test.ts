import { describe, expect, it } from 'vitest';
import * as route from '../../functions/sync';
import { createFakeSwell } from '../helpers/fake-swell';
import { createMockRequest } from '../helpers/mock-request';

const ADMIN = { appId: 'google_merchant_center', installationId: 'i1', storeId: 'test-store', storeUser: { id: 'u1' }, surface: 'admin' };
const CONNECTED = { status: 'connected', merchant_id: '123', private_key: 'SECRET-KEY', access_token: 'SECRET-TOKEN' };

function request(method: string, data: Record<string, any> = {}, swellContext: unknown = ADMIN, { swell } = createFakeSwell({ connection: CONNECTED })) {
  const req = createMockRequest({ method, data, swell: swell as any, appId: 'google_merchant_center', store: { id: 'test-store', url: 'https://test-store.swell.store' } });
  (req as any).swellContext = swellContext;
  return req;
}

describe('sync route', () => {
  it('answers reads only: the dashboard’s buttons are actions now', () => {
    expect(route.config.route).toMatchObject({ methods: ['get'] });
    expect('post' in route).toBe(false);
  });

  it('refuses a component call without admin context', async () => {
    await expect(route.get(request('GET', {}, null))).rejects.toMatchObject({ status: 403 });
    await expect(route.get(request('GET', {}, { ...ADMIN, surface: 'storefront' }))).rejects.toMatchObject({ status: 403 });
    await expect(route.get(request('GET', {}, { ...ADMIN, storeUser: null }))).rejects.toMatchObject({ status: 403 });
  });

  it('returns the dashboard to an admin, without key or token', async () => {
    const view = await route.get(request('GET'));
    expect(view).toMatchObject({ connection: { status: 'connected', merchant_id: '123' }, queue: 0 });
    expect(JSON.stringify(view)).not.toMatch(/SECRET/);
  });
});
