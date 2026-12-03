import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config/index.js';
import { liveEventBus, TASKS_CHANNEL } from '../../src/modules/events/bus.js';
import { useTestApp } from '../support/app.js';
import { contractOperations } from '../support/contract.js';
import { api } from '../support/request.js';

const ALLOWLIST_PATH = fileURLToPath(
  new URL('../contract/unimplemented-operations.json', import.meta.url),
);

function metricValue(
  body: string,
  name: string,
  labels: Record<string, string> = {},
): number | undefined {
  for (const line of body.split('\n')) {
    if (!line.startsWith(name)) {
      continue;
    }
    const separator = line.lastIndexOf(' ');
    if (separator === -1) {
      continue;
    }
    const metric = line.slice(0, separator);
    if (!Object.entries(labels).every(([key, value]) => metric.includes(`${key}="${value}"`))) {
      continue;
    }
    const value = Number(line.slice(separator + 1));
    if (!Number.isNaN(value)) {
      return value;
    }
  }
  return undefined;
}

describe('GET /metrics', () => {
  const getApp = useTestApp({ env: { METRICS_ENABLED: 'true' } });

  it('exposes Prometheus text with HTTP latency and error metrics', async () => {
    const { app } = getApp();

    await api(app).get('/api/v1/health');
    await api(app).get('/api/v1/does-not-exist');

    const response = await api(app).get('/metrics');

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toMatch(/^text\/plain/);
    expect(response.body).toContain('# TYPE http_request_duration_seconds histogram');

    expect(
      metricValue(response.body, 'http_request_duration_seconds_count', {
        method: 'GET',
        route: '/api/v1/health',
        status_code: '200',
      }),
    ).toBeGreaterThan(0);

    expect(
      metricValue(response.body, 'http_request_errors_total', {
        method: 'GET',
        route: 'unmatched',
        status_code: '404',
      }),
    ).toBeGreaterThan(0);
  });

  it('reports database pool state', async () => {
    const { app } = getApp();

    await api(app).get('/api/v1/ready');
    const response = await api(app).get('/metrics');

    for (const state of ['total', 'idle', 'waiting']) {
      const value = metricValue(response.body, 'db_pool_connections', { state });
      expect(value, `missing db_pool_connections{state="${state}"}`).toBeTypeOf('number');
      expect(value).toBeGreaterThanOrEqual(0);
    }
  });

  it('tracks active SSE connections', async () => {
    const { app } = getApp();
    const queue = liveEventBus.subscribe(TASKS_CHANNEL);

    try {
      const response = await api(app).get('/metrics');
      expect(metricValue(response.body, 'sse_active_connections')).toBeGreaterThan(0);
    } finally {
      liveEventBus.unsubscribe(TASKS_CHANNEL, queue);
    }
  });

  it('counts auth rate-limit rejections', async () => {
    const { app } = getApp();

    // Five attempts are allowed by the default budget; the sixth is rejected.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await api(app).post('/api/v1/auth/login', {
        payload: { email: 'nobody@example.com', password: 'wrong password' },
      });
    }

    const response = await api(app).get('/metrics');
    expect(
      metricValue(response.body, 'rate_limit_rejections_total', {
        route: '/api/v1/auth/login',
      }),
    ).toBeGreaterThan(0);
  });
});

describe('metrics opt-out and contract boundary', () => {
  it('does not register /metrics when metrics are disabled', async () => {
    const config = loadConfig({
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      METRICS_ENABLED: 'false',
    });
    const app = await buildApp({ config, logger: false });

    try {
      const response = await app.inject({ method: 'GET', url: '/metrics' });
      expect(response.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('keeps /metrics and /ready outside the frozen contract', async () => {
    const operations = await contractOperations();
    const paths = operations.map((operation) => operation.path);

    expect(paths).not.toContain('/metrics');
    expect(paths).not.toContain('/api/v1/ready');

    const allowlist = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8')) as string[];
    expect(allowlist.some((entry) => entry.includes('/metrics'))).toBe(false);
    expect(allowlist.some((entry) => entry.includes('/ready'))).toBe(false);
  });
});
