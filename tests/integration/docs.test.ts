import { describe, expect, it } from 'vitest';

import { useTestApp } from '../support/app.js';
import { contractOperations, contractPathPrefix } from '../support/contract.js';

describe('generated Swagger documentation', () => {
  const getApp = useTestApp();

  it('serves the Swagger UI at /docs', async () => {
    const response = await getApp().app.inject({ method: 'GET', url: '/docs' });

    expect([200, 302]).toContain(response.statusCode);
    expect(response.headers['content-type']).toMatch(/text\/html/);
  });

  it('serves the generated OpenAPI document at /docs/json', async () => {
    const response = await getApp().app.inject({ method: 'GET', url: '/docs/json' });

    expect(response.statusCode).toBe(200);
    const document = response.json();
    expect(document.info.title).toBe('Template API');
    // Paths are relative to the server URL, as in the contract.
    expect(document.servers).toEqual([{ url: '/api/v1' }]);
    expect(document.paths['/health'].get.responses['200']).toBeDefined();
  });

  it('derives the health schema from the route response schema', async () => {
    const response = await getApp().app.inject({ method: 'GET', url: '/docs/json' });
    const document = response.json();
    const responseSchema = document.paths['/health'].get.responses['200'];

    expect(JSON.stringify(responseSchema)).toContain('status');
  });

  it('lists every frozen-contract operation with its path and operationId', async () => {
    const response = await getApp().app.inject({ method: 'GET', url: '/docs/json' });
    expect(response.statusCode).toBe(200);
    const document = response.json();
    const prefix = await contractPathPrefix();
    const operations = await contractOperations();

    expect(operations).toHaveLength(30);
    for (const operation of operations) {
      const relativePath = operation.path.startsWith(prefix)
        ? operation.path.slice(prefix.length) || '/'
        : operation.path;
      const pathItem = document.paths?.[relativePath];
      expect(
        pathItem,
        `generated document is missing ${operation.method.toUpperCase()} ${relativePath}`,
      ).toBeDefined();

      const generated = pathItem[operation.method];
      expect(
        generated?.operationId,
        `generated ${operation.method.toUpperCase()} ${relativePath} operationId`,
      ).toBe(operation.operationId);
    }
  });
});
