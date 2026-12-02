import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import fp from 'fastify-plugin';
import { jsonSchemaTransform } from 'fastify-type-provider-zod';

/**
 * Developer documentation generated from route Zod schemas.
 *
 * The generated document is a convenience view; `docs/openapi.yaml` remains the
 * contract authority (ADR-0012), so it is deliberately not diffed here.
 */
export const swaggerPlugin = fp(
  async (app) => {
    if (!app.config.docsEnabled) {
      return;
    }

    await app.register(swagger, {
      openapi: {
        openapi: '3.0.3',
        info: {
          title: 'Template API',
          version: '0.1.0',
          description:
            'Generated developer documentation. The checked-in docs/openapi.yaml is the contract authority.',
        },
        servers: [{ url: app.config.apiPrefix }],
        tags: [
          { name: 'auth' },
          { name: 'users' },
          { name: 'tasks' },
          { name: 'roles' },
          { name: 'dashboard' },
          { name: 'password' },
          { name: 'events' },
          { name: 'health' },
        ],
        components: {
          securitySchemes: {
            bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
          },
        },
      },
      transform: jsonSchemaTransform,
    });

    await app.register(swaggerUi, {
      routePrefix: '/docs',
      uiConfig: {
        docExpansion: 'list',
        persistAuthorization: true,
      },
    });
  },
  { name: 'swagger' },
);
