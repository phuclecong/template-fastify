import fp from 'fastify-plugin';

/**
 * Surface the Fastify request id on every response so clients and logs can
 * correlate a request. `genReqId` in the app factory honours an inbound
 * `x-request-id` and otherwise generates a UUID.
 */
export const requestIdPlugin = fp(
  async (app) => {
    app.addHook('onSend', async (request, reply) => {
      reply.header('x-request-id', request.id);
    });
  },
  { name: 'request-id' },
);
