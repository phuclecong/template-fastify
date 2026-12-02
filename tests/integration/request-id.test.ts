import { describe, expect, it } from 'vitest';

import { useTestApp } from '../support/app.js';

describe('request ids', () => {
  const getApp = useTestApp();

  it('generates an x-request-id response header', async () => {
    const response = await getApp().app.inject({ method: 'GET', url: '/api/v1/health' });

    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('echoes an inbound x-request-id', async () => {
    const response = await getApp().app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { 'x-request-id': 'client-supplied-id' },
    });

    expect(response.headers['x-request-id']).toBe('client-supplied-id');
  });
});
