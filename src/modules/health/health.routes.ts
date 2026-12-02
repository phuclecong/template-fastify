import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

export const healthResponseSchema = z.object({ status: z.literal('ok') });

/**
 * Framework liveness check. `/health` is intentionally absent from
 * `docs/openapi.yaml`; `/ready` is added by the database ticket.
 */
export const healthModule: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/health',
    {
      schema: {
        tags: ['health'],
        summary: 'Report service liveness',
        response: { 200: healthResponseSchema },
      },
      config: { operationId: 'health' },
    },
    async () => ({ status: 'ok' as const }),
  );
};
