import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyServerOptions,
  type RawServerDefault,
} from 'fastify';
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';

import type { Config } from './config/index.js';
import { createDbClient } from './db/client.js';
import { REDACT_PATHS, LOG_CENSOR, serializeRequest } from './observability/logging.js';
import { authGuardsPlugin } from './lib/auth-guards.js';
import { createGoogleVerifier } from './lib/google-verifier.js';
import { authModule } from './modules/auth/index.js';
import { dashboardModule } from './modules/dashboard/index.js';
import { eventsModule } from './modules/events/index.js';
import { healthModule } from './modules/health/index.js';
import { passwordModule } from './modules/password/index.js';
import { rolesModule } from './modules/roles/index.js';
import { tasksModule } from './modules/tasks/index.js';
import { usersModule } from './modules/users/index.js';
import { authRateLimitPlugin } from './plugins/auth-rate-limit.js';
import { corsPlugin } from './plugins/cors.js';
import { errorHandlerPlugin } from './plugins/error-handler.js';
import { jwtPlugin } from './plugins/jwt.js';
import { mailerPlugin } from './plugins/mailer.js';
import { metricsPlugin } from './plugins/metrics.js';
import { rateLimitPlugin } from './plugins/rate-limit.js';
import { requestIdPlugin } from './plugins/request-id.js';
import { swaggerPlugin } from './plugins/swagger.js';
import { tracingPlugin } from './plugins/tracing.js';

export type AppInstance = FastifyInstance<
  RawServerDefault,
  IncomingMessage,
  ServerResponse,
  FastifyBaseLogger,
  ZodTypeProvider
>;

export interface RegisteredRoute {
  method: string;
  url: string;
  operationId: string | undefined;
}

/**
 * Route table captured from Fastify's `onRoute` hook.
 *
 * Contract coverage compares this with `docs/openapi.yaml`; reading Fastify's
 * own route registrations avoids brittle `printRoutes` text parsing.
 */
const routeTables = new WeakMap<object, RegisteredRoute[]>();

export function getRegisteredRoutes(app: AppInstance): readonly RegisteredRoute[] {
  return routeTables.get(app) ?? [];
}

function operationIdFor(config: unknown, schema: unknown): string | undefined {
  const fromConfig =
    typeof config === 'object' && config !== null && 'operationId' in config
      ? (config as { operationId?: unknown }).operationId
      : undefined;
  if (typeof fromConfig === 'string') {
    return fromConfig;
  }

  const fromSchema =
    typeof schema === 'object' && schema !== null && 'operationId' in schema
      ? (schema as { operationId?: unknown }).operationId
      : undefined;
  return typeof fromSchema === 'string' ? fromSchema : undefined;
}

/** A pino-compatible destination, used by tests to capture structured logs. */
export interface LogStream {
  write(message: string): void;
}

/**
 * Production logging options: structured JSON with request ids and secret
 * redaction. Exported so the redaction boundary can be exercised through the
 * real app factory (see `logStream` on `BuildAppOptions`).
 */
export function buildLoggerOptions(
  config: Config,
  logStream?: LogStream,
): FastifyServerOptions['logger'] {
  if (config.logLevel === 'silent') {
    return false;
  }

  const options = {
    level: config.logLevel,
    redact: {
      paths: [...REDACT_PATHS],
      censor: LOG_CENSOR,
    },
    serializers: {
      req: serializeRequest,
    },
    ...(logStream === undefined ? {} : { stream: logStream }),
  };

  if (config.nodeEnv === 'development' && logStream === undefined) {
    return {
      ...options,
      transport: {
        target: 'pino-pretty',
        options: { translateTime: 'SYS:standard', ignore: 'pid,hostname' },
      },
    };
  }

  return options as FastifyServerOptions['logger'];
}

export interface BuildAppOptions {
  config: Config;
  /** Override Fastify's logger (tests pass `false`). */
  logger?: FastifyServerOptions['logger'];
  /** Capture the app's structured JSON logs; ignored when `logger` is set. */
  logStream?: LogStream;
}

/**
 * Build the Fastify application.
 *
 * Deliberately does not call `ready()`: tests register probe routes before the
 * first request, and the entrypoint calls `listen()`, which readies the app.
 */
export async function buildApp(options: BuildAppOptions): Promise<AppInstance> {
  const { config } = options;

  const app = Fastify({
    logger:
      options.logger === undefined ? buildLoggerOptions(config, options.logStream) : options.logger,
    genReqId: (request) => {
      const header = request.headers['x-request-id'];
      return typeof header === 'string' && header.length > 0 ? header : randomUUID();
    },
    bodyLimit: 5 * 1024 * 1024,
  }).withTypeProvider<ZodTypeProvider>();

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  const db = createDbClient({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    schema: config.dbSchema,
  });

  app.decorate('config', config);
  app.decorate('db', db);
  // The verifier's JWKS cache is process-wide, so build it once at startup.
  app.decorate('googleVerifier', createGoogleVerifier(config));

  const routes: RegisteredRoute[] = [];
  routeTables.set(app, routes);

  app.addHook('onRoute', (route) => {
    const operationId = operationIdFor(route.config, route.schema);

    // `@fastify/swagger` reads the operation id from the route schema, while
    // the contract-coverage test reads it from route config. Mirror it into the
    // schema (before Swagger's own onRoute hook runs) so `/docs/json` exposes
    // the stable contract operationId as well.
    if (operationId !== undefined && route.schema !== undefined) {
      (route.schema as { operationId?: string }).operationId = operationId;
    }

    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      routes.push({
        method: method.toLowerCase(),
        url: route.url,
        operationId,
      });
    }
  });

  app.addHook('onClose', async () => {
    await db.close();
  });

  app.register(requestIdPlugin);
  app.register(corsPlugin);
  app.register(swaggerPlugin);
  app.register(errorHandlerPlugin);
  app.register(jwtPlugin);
  app.register(mailerPlugin);
  app.register(rateLimitPlugin);
  app.register(authRateLimitPlugin);
  app.register(authGuardsPlugin);
  app.register(metricsPlugin);
  app.register(tracingPlugin);

  app.register(healthModule, { prefix: config.apiPrefix });
  app.register(authModule, { prefix: `${config.apiPrefix}/auth` });
  app.register(usersModule, { prefix: `${config.apiPrefix}/users` });
  app.register(rolesModule, { prefix: `${config.apiPrefix}/roles` });
  app.register(tasksModule, { prefix: `${config.apiPrefix}/tasks` });
  app.register(dashboardModule, { prefix: `${config.apiPrefix}/dashboard` });
  app.register(eventsModule, { prefix: config.apiPrefix });
  app.register(passwordModule, { prefix: config.apiPrefix });

  return app;
}
