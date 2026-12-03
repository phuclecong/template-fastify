import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

import { authenticatedUser } from '../../lib/auth-guards.js';
import { serializeUser, userResponseSchema } from '../../lib/user-serializer.js';

/**
 * Users module: me (implemented), list, delete, role-set replacement (later
 * tickets).
 */
export const usersModule: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/me',
    {
      schema: {
        tags: ['users'],
        summary: "Get the authenticated user's profile",
        response: { 200: userResponseSchema },
      },
      config: { operationId: 'getCurrentUser' },
      preHandler: app.requireAuth,
    },
    async (request) => {
      return serializeUser(app.db, authenticatedUser(request));
    },
  );
};
