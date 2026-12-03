import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { AppInstance } from '../../src/app.js';
import { ERROR_CODES, ProblemDetailError } from '../../src/lib/errors.js';
import { useTestApp } from '../support/app.js';

interface ProblemDetail {
  type: string;
  title: string;
  status: number;
  detail: string;
  code: string;
  message: string;
}

function expectProblem(body: ProblemDetail, status: number, code: string): void {
  expect(Object.keys(body).sort()).toEqual([
    'code',
    'detail',
    'message',
    'status',
    'title',
    'type',
  ]);
  expect(body.status).toBe(status);
  expect(body.code).toBe(code);
  expect(body.message).toBe(body.detail);
  expect(body.message.length).toBeGreaterThan(0);
  expect(body.type).toBe(`https://api.example.com/problems/${code}`);
}

describe('RFC 9457 error envelope', () => {
  const getApp = useTestApp();
  let app: AppInstance;

  // Probe routes must be registered before the app is readied by the first
  // inject(), so they are added in a hook that runs after the fixture builds.
  beforeAll(() => {
    app = getApp().app;
    app.post(
      '/_test/validation',
      {
        schema: {
          body: z.object({ name: z.string().min(1) }),
          response: { 200: z.object({ ok: z.boolean() }) },
        },
      },
      async () => ({ ok: true }),
    );
    app.get('/_test/semantic', async () => {
      throw new ProblemDetailError(400, ERROR_CODES.invalidRequest, 'A semantic request failure.');
    });
    app.get('/_test/boom', async () => {
      throw new Error('boom');
    });
  });

  it('returns a problem detail for an unknown route', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/v1/does-not-exist',
    });

    expect(response.statusCode).toBe(404);
    expectProblem(response.json(), 404, 'not_found');
  });

  it('maps request-schema failures to 422 validation_error', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/_test/validation',
      payload: {},
    });

    expect(response.statusCode).toBe(422);
    expectProblem(response.json(), 422, 'validation_error');
  });

  it('maps malformed JSON on a schema-validated route to 422 validation_error', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: '{not json',
      headers: { 'content-type': 'application/json' },
    });

    expect(response.statusCode).toBe(422);
    expectProblem(response.json(), 422, 'validation_error');
  });

  it('keeps semantic failures at 400 invalid_request', async () => {
    const response = await app.inject({ method: 'GET', url: '/_test/semantic' });

    expect(response.statusCode).toBe(400);
    expectProblem(response.json(), 400, 'invalid_request');
    expect(response.json().detail).toBe('A semantic request failure.');
  });

  it('returns a 500 problem detail when a handler throws', async () => {
    const response = await app.inject({ method: 'GET', url: '/_test/boom' });

    expect(response.statusCode).toBe(500);
    expectProblem(response.json(), 500, 'internal_error');
  });
});
