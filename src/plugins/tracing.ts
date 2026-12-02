import fp from 'fastify-plugin';

/**
 * OpenTelemetry tracing arrives with the observability ticket. When an OTLP
 * endpoint is configured, the tracer is initialised by that ticket; the plugin
 * is registered now to keep the startup order stable.
 */
export const tracingPlugin = fp(
  async (app) => {
    if (app.config.otelExporterOtlpEndpoint === undefined) {
      return;
    }
    app.log.debug({ endpoint: app.config.otelExporterOtlpEndpoint }, 'OTLP export configured');
  },
  { name: 'tracing' },
);
