# syntax=docker/dockerfile:1.7
FROM node:26-bookworm-slim AS dependencies

WORKDIR /app
RUN npm install --global pnpm@12.23.0
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --prod --filter @archway-ai/commerce

FROM node:26-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/Archway-AI/archway-commerce" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.description="Shopify-compatible open-source commerce engine"

WORKDIR /app
COPY --from=dependencies /app/package.json ./
COPY --from=dependencies /app/node_modules ./node_modules
COPY LICENSE NOTICE THIRD_PARTY_NOTICES.md ./
COPY vercel.json ./
COPY src/ ./src/
COPY db/ ./db/
COPY examples/loyalty/ ./examples/loyalty/
COPY packages/pixel/src/ ./packages/pixel/src/
COPY packages/sdk/ ./packages/sdk/
COPY scripts/check-invariants.sql scripts/check-invariants.ts scripts/db-bootstrap-runtime.ts scripts/db-migrate-remote.ts scripts/docker-cron.ts scripts/export-tenant.ts scripts/gov-keys.ts scripts/health-poll.ts scripts/runtime-proof.ts scripts/seed-mockshop.ts ./scripts/
COPY scripts/lib/cloudinary-map.ts scripts/lib/commerce-migrations.ts scripts/lib/database-url.ts scripts/lib/migrate.ts scripts/lib/migration-replay-revisions.ts scripts/lib/mockshop.ts scripts/lib/obsolete-lane-revisions.ts ./scripts/lib/
COPY conformance/lib/oracle.ts ./conformance/lib/
COPY conformance/fixtures/ ./conformance/fixtures/
RUN install -d -o node -g node .data .node-compile-cache

USER node
ENV NODE_COMPILE_CACHE=/app/.node-compile-cache
ENV NODE_COMPILE_CACHE_PORTABLE=1
RUN node -e 'import("./src/server.ts")'
EXPOSE 4318
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --start-interval=2s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '4318') + '/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"]
CMD ["node", "src/server.ts"]
