# Historical: FastAPI on Vercel (superseded)

> **Historical document.** This page describes the retired serverless deployment
> of the previous implementation. It is kept for reference only and must not be
> used for the current service. The Fastify + Drizzle service is deployed with
> Docker; see [docker.md](docker.md) and the [README](../../README.md).

The pre-port service was a Python ASGI application deployed as a single Vercel
Function. Its old checklist covered:

- a serverless PostgreSQL connection string and build-time migration command;
- environment variables consumed by the Python settings model;
- Vercel function duration limits and the resulting unreliability of SSE and
  per-instance rate limiting.

Those constraints no longer apply. The current service runs as a long-lived
container on port `8000`, applies migrations with Drizzle before rollout, and
keeps SSE and rate limiting in-process behind a single replica. The full
historical instructions remain available in git history.
