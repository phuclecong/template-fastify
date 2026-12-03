import fp from 'fastify-plugin';

import { isTracingActive } from '../observability/tracing.js';

/**
 * Tracing is started by the entrypoint (`server.ts`) before the app modules are
 * imported, so auto-instrumentation patches Fastify, `pg`, and `undici` while
 * they load. This plugin only reports the state; it does not start a second
 * tracer.
 */
export const tracingPlugin = fp(
  async (app) => {
    const endpoint = app.config.otelExporterOtlpEndpoint;
    if (endpoint === undefined) {
      app.log.debug('OpenTelemetry tracing is disabled (no OTLP endpoint configured)');
      return;
    }

    if (!isTracingActive()) {
      app.log.warn(
        { endpoint },
        'OTEL_EXPORTER_OTLP_ENDPOINT is set but tracing was not initialised; start the service via server.ts',
      );
      return;
    }

    app.log.debug({ endpoint }, 'OpenTelemetry tracing is enabled');
  },
  { name: 'tracing' },
);
