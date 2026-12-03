import type { FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';

import { AppMetrics } from '../observability/metrics.js';

/**
 * Route label for metrics: the registered route pattern, never the raw URL.
 *
 * Raw URLs carry ids/query strings and would explode label cardinality (and
 * leak resource identifiers). A request that matched no route is `unmatched`.
 */
function routeLabel(request: FastifyRequest): string {
  const url = request.routeOptions.url;
  return typeof url === 'string' && url.length > 0 ? url : 'unmatched';
}

/**
 * Prometheus instrumentation and the internal `/metrics` endpoint.
 *
 * Metrics are opt-in (`METRICS_ENABLED`); when disabled the route is absent so
 * the service stays exactly as it was. The endpoint is deliberately registered
 * at `/metrics`, outside the `/api/v1` contract prefix and `docs/openapi.yaml`.
 */
export const metricsPlugin = fp(
  async (app) => {
    if (!app.config.metricsEnabled) {
      app.decorate('metrics', null);
      return;
    }

    const metrics = new AppMetrics(app.db);
    const requestStarts = new WeakMap<FastifyRequest, bigint>();

    app.decorate('metrics', metrics);

    app.addHook('onRequest', async (request) => {
      requestStarts.set(request, process.hrtime.bigint());
    });

    app.addHook('onResponse', async (request, reply) => {
      const started = requestStarts.get(request);
      if (started === undefined) {
        return;
      }
      requestStarts.delete(request);
      const durationSeconds = Number(process.hrtime.bigint() - started) / 1e9;
      metrics.observeHttp({
        method: request.method,
        route: routeLabel(request),
        statusCode: reply.statusCode,
        durationSeconds,
      });
    });

    app.addHook('onClose', async () => {
      metrics.close();
    });

    app.get('/metrics', async (_request, reply) => {
      reply.header('content-type', metrics.contentType);
      return metrics.render();
    });
  },
  { name: 'metrics' },
);
