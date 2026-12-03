import { describe, expect, it } from 'vitest';

import { useTestApp } from '../support/app.js';

describe('CORS from configuration', () => {
  const getApp = useTestApp();

  it('answers preflight for a configured origin', async () => {
    const response = await getApp().app.inject({
      method: 'OPTIONS',
      url: '/api/v1/auth/login',
      headers: {
        origin: 'http://localhost:5174',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });

    expect(response.statusCode).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe('http://localhost:5174');
    expect(response.headers['access-control-allow-methods']).toContain('POST');
    expect(response.headers['access-control-allow-methods']).not.toContain('QUERY');
    expect(response.headers['access-control-allow-headers']).toMatch(/content-type/i);
  });

  it('adds the origin header to a simple allowed request', async () => {
    const response = await getApp().app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { origin: 'http://localhost:5173' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBe('http://localhost:5173');
  });

  it('omits the origin header for a disallowed origin', async () => {
    const response = await getApp().app.inject({
      method: 'GET',
      url: '/api/v1/health',
      headers: { origin: 'http://evil.example.com' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});
