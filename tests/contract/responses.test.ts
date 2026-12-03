import { describe, expect, it } from 'vitest';

import { assertContractResponse, validateContractResponse } from '../support/contract.js';
import { inject } from '../support/request.js';
import { useTestApp } from '../support/app.js';

describe('contract response conformance', () => {
  const getApp = useTestApp();

  it('validates an actual Fastify response against the contract', async () => {
    const response = await inject(getApp().app, 'GET', '/api/v1/tasks/does-not-exist');

    // getTask is implemented and guarded: an anonymous read is a contract 401.
    expect(response.statusCode).toBe(401);
    await expect(assertContractResponse('getTask', 401, response.json())).resolves.toBeUndefined();
  });

  it('rejects a body that does not satisfy the contract schema', async () => {
    const result = await validateContractResponse('getTask', 404, { unexpected: true });

    expect(result).toBeDefined();
    expect(result?.message).toMatch(/not valid/i);
  });

  it('rejects a status code the operation does not declare', async () => {
    const result = await validateContractResponse('getTask', 418, {});

    expect(result).toBeDefined();
  });
});
