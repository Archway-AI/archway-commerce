# syntax=docker/dockerfile:1.7
FROM node:26-bookworm-slim AS dependencies

WORKDIR /app
RUN npm install --global pnpm@12.23.0
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --prod --filter @archway-ai/commerce
# Drop what the Postgres-only engine never loads: the optional sql.js peer that drizzle-orm picks up from a workspace sibling, type
# declarations and source maps, and drizzle-orm's drivers for other databases. The runtime stage imports src/server.ts to prove the rest resolves.
RUN rm -rf node_modules/.pnpm/sql.js@* \
 && find node_modules -type l -name sql.js -delete \
 && find node_modules -type f \( -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.map' \) -delete \
 && for orm in node_modules/.pnpm/drizzle-orm@*/node_modules/drizzle-orm; do \
      rm -rf "$orm/aws-data-api" "$orm/better-sqlite3" "$orm/bun-sql" "$orm/bun-sqlite" "$orm/d1" "$orm/durable-sqlite" \
        "$orm/expo-sqlite" "$orm/gel" "$orm/gel-core" "$orm/libsql" "$orm/mysql-core" "$orm/mysql-proxy" "$orm/mysql2" \
        "$orm/op-sqlite" "$orm/pglite" "$orm/planetscale-serverless" "$orm/prisma/mysql" "$orm/prisma/sqlite" \
        "$orm/singlestore" "$orm/singlestore-core" "$orm/singlestore-proxy" "$orm/sql-js" "$orm/sqlite-core" \
        "$orm/sqlite-proxy" "$orm/tidb-serverless" "$orm/xata-http" \
      && test -f "$orm/pg-core/index.js" && test -f "$orm/node-postgres/index.js" || exit 1; \
    done

FROM node:26-alpine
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
COPY examples/demo-storefront/ ./examples/demo-storefront/
COPY examples/tour.ts ./examples/tour.ts
COPY packages/pixel/src/ ./packages/pixel/src/
COPY packages/sdk/ ./packages/sdk/
COPY scripts/check-invariants.sql scripts/check-invariants.ts scripts/create-shop.ts scripts/db-bootstrap-runtime.ts scripts/db-migrate-remote.ts scripts/docker-cron.ts scripts/export-tenant.ts scripts/gov-keys.ts scripts/health-poll.ts scripts/runtime-proof.ts scripts/seed-mockshop.ts ./scripts/
COPY scripts/lib/cloudinary-map.ts scripts/lib/commerce-migrations.ts scripts/lib/database-url.ts scripts/lib/migrate.ts scripts/lib/migration-replay-revisions.ts scripts/lib/mockshop.ts scripts/lib/obsolete-lane-revisions.ts ./scripts/lib/
COPY conformance/lib/oracle.ts ./conformance/lib/
COPY conformance/fixtures/ ./conformance/fixtures/
RUN mkdir -p .data .node-compile-cache && chown node:node .data .node-compile-cache

USER node
ENV NODE_COMPILE_CACHE=/app/.node-compile-cache
ENV NODE_COMPILE_CACHE_PORTABLE=1
RUN node -e 'import("./src/server.ts")'
EXPOSE 4318
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --start-interval=2s --retries=5 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '4318') + '/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"]
CMD ["node", "src/server.ts"]
