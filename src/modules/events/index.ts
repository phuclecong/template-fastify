import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

/**
 * Events module: in-process SSE bus for live inbox invalidation. Routes are
 * added by the tasks/dashboard ticket.
 */
export const eventsModule: FastifyPluginAsyncZod = async (_app) => {};
