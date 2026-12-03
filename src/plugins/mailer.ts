import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';

import { selectMailer, warnIfPasswordResetUndeliverable } from '../lib/mailer.js';

/**
 * App-level mail transport.
 *
 * Decorates `app.mailer` with the transport selected from configuration.
 * Tests replace it with a recording double; routes never read configuration to
 * decide how to deliver.
 */
export const mailerPlugin: FastifyPluginAsync = fp(
  async (app) => {
    app.decorate('mailer', selectMailer(app.config, app.log));

    app.addHook('onReady', async () => {
      warnIfPasswordResetUndeliverable(app.config, app.log);
    });
  },
  { name: 'mailer' },
);
