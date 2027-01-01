# syntax=docker/dockerfile:1.7
# Build from the repository root, which holds the workspace and its lockfile:
#   docker build --file apps/admin/Dockerfile .
FROM node:26-bookworm-slim AS build

WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm install --global pnpm@12.23.0
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/admin/package.json ./apps/admin/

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
# next.config.ts turns the image optimizer off, so its lazily loaded sharp and libvips binaries are dead weight. Turbopack's server trace
# copies them anyway and does not apply outputFileTracingExcludes to it.
RUN cd apps/admin/.next/standalone/node_modules \
 && rm -rf .pnpm/sharp@* .pnpm/@img+* \
 && find . -type l \( -name sharp -o -path '*/@img/*' \) -delete \
 && find . -depth -type d -name @img -empty -delete

# The runtime copies only the JavaScript standalone server and static assets, so it runs on Alpine while the build stays on Debian.
FROM node:26-alpine
LABEL org.opencontainers.image.source="https://github.com/Archway-AI/archway-commerce" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.description="Merchant admin for Archway Commerce"

WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3713
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.md ./
COPY apps/admin/src/lib/csp.ts apps/admin/src/lib/dev-origins.ts apps/admin/src/lib/request-body.ts ./apps/admin/src/lib/
COPY --from=build --chown=node:node /app/apps/admin/.next/standalone ./
COPY --from=build --chown=node:node /app/apps/admin/.next/static ./apps/admin/.next/static

USER node
EXPOSE 3713
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --start-interval=2s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '3713') + '/api/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"]
CMD ["node", "apps/admin/server.js"]
