# syntax=docker/dockerfile:1

ARG NODE_VERSION=24
ARG PNPM_VERSION=11.10.0

# --- Dependencies (including dev, needed to compile) -------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS deps
ARG PNPM_VERSION
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN npm install --global pnpm@${PNPM_VERSION}
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# --- Build -------------------------------------------------------------------
FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

# --- Production-only artifact -------------------------------------------------
# `pnpm deploy` produces a self-contained production tree (prod dependencies
# only, resolved from the lockfile). This is a single-package workspace that
# does not use `inject-workspace-packages`, so pnpm 11 requires `--legacy` for
# the deploy implementation; there are no workspace-injected dependencies to
# preserve.
FROM build AS production
RUN pnpm --filter template-fastify deploy --legacy --prod /prod

# --- Runtime -----------------------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production

RUN apt-get update \
  && apt-get install --yes --no-install-recommends tini ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
# package.json carries `"type": "module"`; the deployed node_modules is already
# the production-only tree.
COPY --from=production /prod/package.json ./
COPY --from=production /prod/node_modules ./node_modules
COPY --from=production /prod/dist ./dist
# `tsc` does not copy the Drizzle SQL/meta files; the migration runner resolves
# them next to its compiled module so the startup migration and the one-off
# migrate/baseline jobs work in the production image.
COPY --from=production /prod/src/db/migrations ./dist/db/migrations

# The node image ships an unprivileged `node` user (uid 1000).
USER node
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '8000') + '/api/v1/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/server.js"]
