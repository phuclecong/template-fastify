import { describe, expect, it } from 'vitest';
import type { LightMyRequestResponse } from 'fastify';

import { api } from '../support/request.js';
import { PASSWORD } from '../support/auth.js';
import { useTestApp } from '../support/app.js';

const LIMIT = 3;

function expectTooManyRequests(response: LightMyRequestResponse): void {
  expect(response.statusCode).toBe(429);
  const body = response.json();
  expect(Object.keys(body).sort()).toEqual([
    'code',
    'detail',
    'message',
    'status',
    'title',
    'type',
  ]);
  expect(body.status).toBe(429);
  expect(body.code).toBe('too_many_requests');
  expect(body.message).toBe(body.detail);
  expect(body.type).toBe('https://api.example.com/problems/too_many_requests');
  expect(body.title).toBe('Too many requests');
}

describe('auth rate limiting (per IP, per endpoint)', () => {
  const getApp = useTestApp({
    seedRoles: true,
    env: {
      AUTH_RATE_LIMIT_MAX_ATTEMPTS: String(LIMIT),
      AUTH_RATE_LIMIT_WINDOW_SECONDS: '3600',
    },
  });

  it('limits login attempts', async () => {
    for (let attempt = 0; attempt < LIMIT; attempt += 1) {
      const response = await api(getApp().app).post('/api/v1/auth/login', {
        payload: { email: 'ada@example.com', password: 'wrong password here' },
      });
      expect(response.statusCode).toBe(401);
    }

    expectTooManyRequests(
      await api(getApp().app).post('/api/v1/auth/login', {
        payload: { email: 'ada@example.com', password: 'wrong password here' },
      }),
    );
  });

  it('limits registration attempts', async () => {
    for (let attempt = 0; attempt < LIMIT; attempt += 1) {
      const response = await api(getApp().app).post('/api/v1/auth/register', {
        payload: {
          name: `User ${attempt}`,
          email: `user${attempt}@example.com`,
          password: PASSWORD,
        },
      });
      expect(response.statusCode).toBe(201);
    }

    expectTooManyRequests(
      await api(getApp().app).post('/api/v1/auth/register', {
        payload: { name: 'User Over', email: 'user-over@example.com', password: PASSWORD },
      }),
    );
  });

  it('limits refresh attempts', async () => {
    for (let attempt = 0; attempt < LIMIT; attempt += 1) {
      const response = await api(getApp().app).post('/api/v1/auth/refresh', {
        payload: { refreshToken: 'not-a-real-token' },
      });
      expect(response.statusCode).toBe(401);
    }

    expectTooManyRequests(
      await api(getApp().app).post('/api/v1/auth/refresh', {
        payload: { refreshToken: 'not-a-real-token' },
      }),
    );
  });

  it('limits forgot-password attempts', async () => {
    for (let attempt = 0; attempt < LIMIT; attempt += 1) {
      const response = await api(getApp().app).post('/api/v1/auth/forgot-password', {
        payload: { email: 'nobody@example.com' },
      });
      expect(response.statusCode).toBe(202);
    }

    expectTooManyRequests(
      await api(getApp().app).post('/api/v1/auth/forgot-password', {
        payload: { email: 'nobody@example.com' },
      }),
    );
  });

  it('limits reset-password attempts', async () => {
    for (let attempt = 0; attempt < LIMIT; attempt += 1) {
      const response = await api(getApp().app).post('/api/v1/auth/reset-password', {
        payload: { token: 'not-a-real-token', newPassword: PASSWORD },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().code).toBe('invalid_token');
    }

    expectTooManyRequests(
      await api(getApp().app).post('/api/v1/auth/reset-password', {
        payload: { token: 'not-a-real-token', newPassword: PASSWORD },
      }),
    );
  });

  it('keys budgets per endpoint so one path does not exhaust another', async () => {
    for (let attempt = 0; attempt < LIMIT; attempt += 1) {
      expect(
        (
          await api(getApp().app).post('/api/v1/auth/refresh', {
            payload: { refreshToken: 'not-a-real-token' },
          })
        ).statusCode,
      ).toBe(401);
    }

    // The login budget is untouched by the exhausted refresh budget.
    const login = await api(getApp().app).post('/api/v1/auth/login', {
      payload: { email: 'nobody@example.com', password: 'wrong password here' },
    });
    expect(login.statusCode).toBe(401);
  });
});
