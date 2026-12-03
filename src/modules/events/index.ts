import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

import { authenticateAccessToken } from '../../lib/auth-guards.js';
import { ERROR_CODES, ProblemDetailError } from '../../lib/errors.js';
import { eventStream, TASKS_CHANNEL } from './bus.js';

/** Only the Tasks channel exists in phase 1. */
const SUPPORTED_CHANNELS: ReadonlySet<string> = new Set([TASKS_CHANNEL]);
const UNKNOWN_CHANNEL_DETAIL = 'Unknown channel.';

/**
 * Query parameters are deliberately optional here.
 *
 * The reference authenticates from `access_token` before validating `channel`,
 * so a missing token must be 401 even when the channel is absent or unknown;
 * the handler enforces both in that order.
 */
export const eventQuerySchema = z.object({
  channel: z.string().optional(),
  access_token: z.string().optional(),
});

/**
 * Events module: the SSE invalidation stream the Host consumes.
 *
 * The response is a raw `text/event-stream`; it is never compressed and tells
 * nginx not to buffer it.
 */
export const eventsModule: FastifyPluginAsyncZod = async (app) => {
  app.get(
    '/events',
    {
      schema: {
        tags: ['events'],
        summary: 'Subscribe to live invalidation events',
        querystring: eventQuerySchema,
      },
      config: { operationId: 'streamEvents' },
    },
    async (request, reply) => {
      const { channel, access_token: accessToken } = request.query;

      // Auth first: a missing/invalid token is 401 regardless of the channel.
      await authenticateAccessToken(app, accessToken);

      if (channel === undefined || !SUPPORTED_CHANNELS.has(channel)) {
        throw new ProblemDetailError(422, ERROR_CODES.validationError, UNKNOWN_CHANNEL_DETAIL);
      }

      reply.hijack();
      const raw = reply.raw;
      // `reply.hijack()` takes the socket out of Fastify's lifecycle, so the
      // @fastify/cors onSend hook never runs. The Host opens this stream from a
      // different origin with EventSource, so the CORS header must be written
      // here; the reference's CORSMiddleware added it to the streaming
      // response automatically.
      const origin = request.headers.origin;
      const allowedOrigin =
        origin !== undefined &&
        (app.config.corsOrigins.includes('*') || app.config.corsOrigins.includes(origin))
          ? origin
          : undefined;

      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Accel-Buffering': 'no',
        Connection: 'keep-alive',
        ...(allowedOrigin === undefined
          ? {}
          : {
              'Access-Control-Allow-Origin': allowedOrigin,
              'Access-Control-Allow-Credentials': 'true',
              Vary: 'Origin',
            }),
      });

      const disconnect = new AbortController();
      const onClose = (): void => disconnect.abort();
      request.raw.on('close', onClose);

      try {
        for await (const frame of eventStream(channel, { signal: disconnect.signal })) {
          if (disconnect.signal.aborted || raw.destroyed) {
            break;
          }
          raw.write(frame);
        }
      } finally {
        request.raw.off('close', onClose);
        if (!raw.destroyed) {
          raw.end();
        }
      }
    },
  );
};
