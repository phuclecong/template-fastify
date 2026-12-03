import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

export const healthResponseSchema = z.object({ status: z.literal('ok') });

export const readyResponseSchema = z.object({
  status: z.enum(['ok', 'error']),
  database: z.enum(['up', 'down']),
});

/**
 * Framework liveness and readiness checks. Both are intentionally absent from
 * `docs/openapi.yaml`: they are operational routes, not part of the frozen
 * contract.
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

  app.get(
    '/ready',
    {
      schema: {
        tags: ['health'],
        summary: 'Report database readiness',
        response: { 200: readyResponseSchema, 503: readyResponseSchema },
      },
      config: { operationId: 'ready' },
    },
    async (_request, reply) => {
      try {
        await app.db.pool.query('SELECT 1');
        return { status: 'ok' as const, database: 'up' as const };
      } catch (error) {
        app.log.warn({ err: error }, 'readiness probe failed');
        return reply.code(503).send({ status: 'error' as const, database: 'down' as const });
      }
    },
  );
};
