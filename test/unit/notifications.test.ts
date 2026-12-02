/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import broken from '../../notifications/connection-broken.json';
import template from '../../notifications/connection-broken.tpl?raw';

describe('connection-broken notification', () => {
  it('fires on the update that makes the connection broken', () => {
    // A bare field is the record after the write, `$record` the record before it.
    expect(broken.conditions).toEqual({ status: 'broken', $record: { status: { $ne: 'broken' } } });
    expect(broken.event).toBe('updated');
  });

  it('emails the store admins every time it breaks', () => {
    expect(broken.repeat).toBe(true);
    expect(broken.admin).toBe(true);
  });

  it('links to the app’s settings in the dashboard, not the storefront', () => {
    // `app.admin_url` is the app's page in the environment the email is sent from.
    expect(template).toContain('href="{{ app.admin_url }}?tab=settings"');
    expect(template).not.toContain('store.url');
    expect(template).not.toContain('store.admin_url');
  });
});
