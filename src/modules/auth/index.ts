import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

/**
 * Auth module (phase 1): register, login, google, refresh, logout,
 * forgot-password, reset-password. Routes are added by later tickets.
 */
export const authModule: FastifyPluginAsyncZod = async (_app) => {};
