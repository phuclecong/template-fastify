import { describe, expect, it } from 'vitest';

import { useTestApp } from '../support/app.js';

describe('GET /api/v1/health', () => {
  const getApp = useTestApp();

  it('reports liveness under the API prefix', async () => {
    const response = await getApp().app.inject({ method: 'GET', url: '/api/v1/health' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(response.json()).toEqual({ status: 'ok' });
  });

  it('keeps readiness separate from liveness', async () => {
    const response = await getApp().app.inject({ method: 'GET', url: '/api/v1/ready' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', database: 'up' });
  });
});
