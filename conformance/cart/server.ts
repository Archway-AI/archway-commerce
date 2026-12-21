import { createHash } from "node:crypto";
import { serve } from "@hono/node-server";
import { defaultFieldResolver, experimentalExecuteIncrementally, isObjectType, parse, validate } from "graphql";
import { Hono } from "hono";
import { eq } from "drizzle-orm";
import { cartResolvers } from "../../src/cart/resolvers.ts";
import type { Ctx, ResolverMap } from "../../src/context.ts";
import { createDb } from "../../src/db/client.ts";
import { safeGraphqlResult } from "../../src/ops/http.ts";
import { API_VERSION } from "../../src/http/api-version.ts";
import { shops } from "../../src/db/schema.ts";
import { loadStorefrontSchema } from "../../src/schema.ts";

const url = process.env.DATABASE_URL;
// The cart flow writes carts and nothing else: it runs only on a database whose name ends in _cart (commerce_cart, or a lane's own, like commerce_p_cart).
if (!url || !/^\/commerce(_[a-z0-9]+)*_cart$/.test(new URL(url).pathname)) throw new Error("Use a test database named commerce_cart (or commerce_<lane>_cart).");
const { pool, db } = createDb(url);
const schema = loadStorefrontSchema();
// Shopify's introspection marks this implementation ID deprecated while Node.id is active.
const mediaPresentation = schema.getType("MediaPresentation");
if (isObjectType(mediaPresentation)) mediaPresentation.getFields().id.deprecationReason = undefined;
const resolvers: ResolverMap = cartResolvers;
const app = new Hono();

app.post(`/api/${API_VERSION}/graphql.json`, async c => {
  const token = c.req.header("X-Shopify-Storefront-Access-Token") ?? "";
  const hash = createHash("sha256").update(token).digest("hex");
  const [shop] = await db.select({ orgId: shops.orgId }).from(shops).where(eq(shops.storefrontTokenSha256, hash));
  if (!shop) return c.json({ errors: [{ message: "Unauthorized" }] }, 401);

  const { query, variables, operationName } = await c.req.json();
  const contextValue: Ctx = {
    orgId: shop.orgId,
    db,
    country: variables?.country ?? null,
    language: variables?.language ?? null,
  };
  const document = parse(query);
  const errors = validate(schema, document);
  if (errors.length) return c.json({ errors });
  const result = await experimentalExecuteIncrementally({
    schema,
    document,
    variableValues: variables,
    operationName,
    contextValue,
    fieldResolver(parent, args, ctx, info) {
      const resolve = resolvers[info.parentType.name]?.[info.fieldName] ?? defaultFieldResolver;
      return resolve(parent, args, ctx, info);
    },
  });
  if ("initialResult" in result) return c.json({ errors: [{ message: "The cart test server does not stream responses" }] }, 400);
  return c.json(safeGraphqlResult(result));
});

const port = Number(process.env.PORT ?? 4318);
const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => {
  console.log(`Cart test server listening on http://127.0.0.1:${port}`);
});
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
  server.close();
  void pool.end();
});
