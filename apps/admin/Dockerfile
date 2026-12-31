# syntax=docker/dockerfile:1.7
# Build from the repository root, which holds the workspace and its lockfile:
#   docker build --file apps/admin/Dockerfile .
FROM node:26-bookworm-slim AS workspace

WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm install --global pnpm@12.23.0
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/admin/package.json ./apps/admin/

FROM workspace AS build

RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --filter @archway-ai/commerce-admin...
COPY apps/admin/next.config.ts apps/admin/postcss.config.mjs apps/admin/tsconfig.json ./apps/admin/
COPY apps/admin/src/ ./apps/admin/src/
# src/lib/console-oidc.ts re-exports the engine's token verifier.
COPY src/auth/console-oidc.ts ./src/auth/
# src/lib/staff-roles.ts imports the engine's staff role presets and scopes.
COPY src/governance/staff-roles.ts ./src/governance/
# src/lib/console-app-manifest.ts imports the root archway.console-app.v1 manifest.
COPY console-app.manifest.json ./
RUN pnpm --filter @archway-ai/commerce-admin build && rm -rf apps/admin/.next/cache

FROM workspace AS dependencies

RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --prod --filter @archway-ai/commerce-admin...

FROM node:26-bookworm-slim

WORKDIR /app/apps/admin
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
COPY --from=dependencies /app/node_modules /app/node_modules
COPY --from=dependencies /app/apps/admin/node_modules ./node_modules
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.md ./
COPY apps/admin/package.json apps/admin/next.config.ts apps/admin/tsconfig.json ./
# next.config.ts imports these when the server starts.
COPY apps/admin/src/lib/csp.ts apps/admin/src/lib/dev-origins.ts apps/admin/src/lib/request-body.ts ./src/lib/
COPY --from=build --chown=node:node /app/apps/admin/.next ./.next

USER node
EXPOSE 3713
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --start-interval=2s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '3713') + '/api/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"]
# Next ignores HOSTNAME, so the address that Docker's port forwarding needs is an argument. exec lets Next receive SIGTERM.
CMD ["sh", "-c", "exec node node_modules/next/dist/bin/next start --hostname 0.0.0.0 --port \"${PORT:-3713}\""]
