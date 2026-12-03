import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config/index.js';
import { contractOperations } from '../support/contract.js';
import { useTestApp } from '../support/app.js';

const ALLOWLIST_PATH = fileURLToPath(
  new URL('../contract/unimplemented-operations.json', import.meta.url),
);

describe('GET /api/v1/ready', () => {
  const getApp = useTestApp();

  it('reports database connectivity under the API prefix', async () => {
    const response = await getApp().app.inject({ method: 'GET', url: '/api/v1/ready' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(response.json()).toEqual({ status: 'ok', database: 'up' });
  });

  it('reports 503 when the database is unreachable', async () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: 'postgresql://localhost:1/template_fastify_unreachable',
      DOCS_ENABLED: 'false',
      METRICS_ENABLED: 'false',
    });
    const app = await buildApp({ config, logger: false });

    try {
      const response = await app.inject({ method: 'GET', url: '/api/v1/ready' });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ status: 'error', database: 'down' });
    } finally {
      await app.close();
    }
  });

  it('stays outside the frozen contract and its coverage allowlist', async () => {
    const operations = await contractOperations();
    expect(operations.some((operation) => operation.path === '/api/v1/ready')).toBe(false);

    const allowlist = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8')) as string[];
    expect(allowlist.some((entry) => entry.includes('/ready'))).toBe(false);
  });
});
