import fp from 'fastify-plugin';

/**
 * Prometheus metrics (`/metrics`) arrive with the observability ticket.
 * The plugin exists now so the app wiring is stable.
 */
export const metricsPlugin = fp(
  async (app) => {
    if (!app.config.metricsEnabled) {
      return;
    }
    app.log.debug('metrics collection is enabled by the observability ticket');
  },
  { name: 'metrics' },
);
