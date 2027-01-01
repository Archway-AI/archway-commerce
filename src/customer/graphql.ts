// The Customer Account API: POST /:shopId/account/customer/api/:version/graphql, the URL Hydrogen's client builds from the shop id.
// The base schema is derived from @shopify/hydrogen 2026.10.2 as zero-prose SDL (`customer-account.schema.graphql`, API version 2026-10), with
// resolvers for what storefronts call: the customer, their orders and one order, saved addresses (create, update, delete, default),
// the customer's name, and email marketing consent. A field nobody here has a value for answers null, or an empty list or connection
// when Shopify's schema requires one.
//
// `Authorization` carries the access token itself, with no `Bearer` (Hydrogen sends it that way; a `Bearer ` prefix is accepted too).
// The customer comes from the token and from nothing in the query, so a query cannot name another customer's data.
import { readFileSync } from "node:fs";
import { buildSchema as buildGraphqlSchema, experimentalExecuteIncrementally, extendSchema, getOperationAST, isListType, isNonNullType, isObjectType, parse } from "graphql";
import type { GraphQLOutputType, GraphQLSchema } from "graphql";
import { checkedDocument } from "../http/document-cache.ts";
import { MAX_LIST_VALUES, argumentLimitError, budgetError, budgetOf, countListValues, limitRootLookups, listValuesError, readBounded, responseSizeError } from "../http/query-budget.ts";
import { rejectUnsupportedRoots } from "../http/unsupported-roots.ts";
import { Hono } from "hono";
import { withReadOnlyOrgTx, withTx } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { parseGid } from "../format.ts";
import { clientQueryError, safeGraphqlResult } from "../ops/http.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import type { LimiterFactory } from "../orders/rate-limit.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { calculateAccountReturn, addressRowNode, customerNode, loadCustomer, loadOrder, orderDiscountsForAccount, orderLinesForAccount, orderNode, plainId, returnForAccount, returnNode, shopCurrency, once } from "./account.ts";
import { UserError } from "../admin/input.ts";
import { draftOrderForAccount } from "./draft-orders.ts";
import { reasonOfDefinitionId } from "../returns/reasons.ts";
import { parseRequestBody, requestReturn } from "../returns/store.ts";
import { changeAccountMetafields } from "./account-metafields.ts";
import type { AccountCtx } from "./account.ts";
import { createAddress, deleteAddress, updateAddress } from "./addresses.ts";
import type { AddressInput } from "./addresses.ts";
import { recordEmailConsent } from "./consent.ts";
import type { CustomerDeps } from "./config.ts";
import { requireSecret } from "./config.ts";
import { resolveByCustomerSession } from "../shop/resolve.ts";
import { updateProfile } from "./profile.ts";
import { subscriptionMutations } from "../subscriptions/customer-api.ts";
import { shops } from "../db/schema.ts";
import { eq } from "drizzle-orm";
import { gid } from "../format.ts";
import { unsupportedVersion } from "../http/api-version.ts";
import { ACCOUNT_SCOPE } from "./clients.ts";
import { imageUrlResolvers, shopImageTransform } from "../storage/image-resolvers.ts";

/** What a required list, connection or flag answers when the object has no value for it. Anything else required stays an error. */
function emptyFor(type: GraphQLOutputType): unknown {
  if (!isNonNullType(type)) return null;
  const inner = type.ofType;
  if (isListType(inner)) return [];
  if (isObjectType(inner)) {
    const fields = inner.getFields();
    if (fields.nodes && fields.edges && fields.pageInfo) {
      return { nodes: [], edges: [], pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null } };
    }
    return undefined;
  }
  switch ((inner as { name?: string }).name) {
    case "Boolean": return false;
    case "Int": case "Float": return 0;
    case "String": return "";
    default: return undefined;
  }
}

/** graphql-js's default resolver, extended: a function-valued property is called with the field's arguments, a missing one gets `emptyFor`. */
export const fieldResolver = (source: any, args: any, ctx: AccountCtx, info: any) => {
  const value = source?.[info.fieldName];
  if (typeof value === "function") return value(args, ctx, info);
  return value !== undefined ? value : emptyFor(info.returnType);
};

const userErrors = (errors: { code: string; field: string[]; message: string }[]) =>
  errors.map((e) => ({ code: e.code === "COUNTRY_CODE_NOT_VALID" ? "COUNTRY_NOT_EXIST" : e.code, field: e.field, message: e.message }));

const addressIdOf = (id: string): bigint | null => {
  const parsed = parseGid(plainId(id));
  return parsed?.type === "CustomerAddress" ? BigInt(parsed.id) : null;
};
const ADDRESS_NOT_FOUND = [{ code: "ADDRESS_ID_DOES_NOT_EXIST", field: ["addressId"], message: "Address does not exist" }];

const emailAddress = async (ctx: AccountCtx) => {
  const customer = await loadCustomer(ctx);
  return customer ? (customerNode(ctx, customer).emailAddress) : null;
};

/** Where the current time comes from: the deps' clock, so tests can move it. */
const now = (ctx: AccountCtx) => ctx.deps.now();

async function setConsent(ctx: AccountCtx, state: "subscribed" | "unsubscribed", optIn = false) {
  const updated = await recordEmailConsent(ctx.db, ctx.principal.orgId, ctx.principal.customerId, state, "account", now(ctx));
  ctx.memo.delete("customer");
  const addr = updated ? await emailAddress(ctx) : null;
  const errors = !updated
    ? [{ code: "EMAIL_ADDRESS_NOT_FOUND", field: [], message: "Customer does not exist" }]
    : !addr
      ? [{ code: optIn ? "FAILED" : state === "subscribed" ? "FAILED_TO_SUBSCRIBE" : "FAILED_TO_UNSUBSCRIBE", field: [], message: "Customer does not exist" }]
      : [];
  return optIn ? { customerEmailAddress: addr, userErrors: errors } : { emailAddress: addr, userErrors: errors };
}

export const customerAccountResolvers: Record<string, Record<string, (parent: unknown, args: any, ctx: AccountCtx) => unknown>> = {
  QueryRoot: {
    customer: async (_p, _a, ctx) => {
      const customer = await loadCustomer(ctx);
      return customer ? customerNode(ctx, customer) : null;
    },
    order: async (_p, { id }: { id: string }, ctx) => {
      const parsed = parseGid(plainId(id));
      if (parsed?.type !== "Order") return null;
      const row = await loadOrder(ctx, BigInt(parsed.id));
      return row ? orderNode(ctx, row) : null;
    },
    draftOrder: (_p, { id }: { id: string }, ctx) => draftOrderForAccount(ctx, id),
    return: (_p, { id }: { id: string }, ctx) => returnForAccount(ctx, id),
    returnCalculate: (_p, { input }, ctx) => calculateAccountReturn(ctx, input),
    shop: async (_p, _a, ctx) => {
      const [shop] = await once(ctx, "shop-row", () => ctx.db.select().from(shops).where(eq(shops.orgId, ctx.principal.orgId)));
      return { __typename: "Shop", id: gid("Shop", 1), name: shop?.name ?? "", url: ctx.deps.storefrontUrl, myshopifyDomain: shop?.myshopifyDomain ?? new URL(ctx.deps.publicUrl).host, email: shop?.contactEmail ?? "", currency: await shopCurrency(ctx) };
    },
  },
  Mutation: {
    metafieldsSet: (_p, { metafields }, ctx) => changeAccountMetafields(ctx, "set", metafields),
    metafieldsDelete: (_p, { metafields }, ctx) => changeAccountMetafields(ctx, "delete", metafields),
    customerAddressCreate: async (_p, { address, defaultAddress }: { address: AddressInput; defaultAddress?: boolean | null }, ctx) => {
      const result = await createAddress(ctx.db, ctx.principal.orgId, ctx.principal.customerId, address ?? {}, defaultAddress === true, now(ctx), { requireZone: true });
      ctx.memo.delete("addresses");
      return { customerAddress: result.address ? addressRowNode(result.address) : null, userErrors: userErrors(result.errors) };
    },
    customerAddressUpdate: async (_p, args: { addressId: string; address?: AddressInput | null; defaultAddress?: boolean | null }, ctx) => {
      const legacyId = addressIdOf(args.addressId);
      if (legacyId === null) return { customerAddress: null, userErrors: ADDRESS_NOT_FOUND };
      const result = await updateAddress(ctx.db, ctx.principal.orgId, ctx.principal.customerId, legacyId, args.address ?? null, args.defaultAddress ?? null, now(ctx), { requireZone: true });
      ctx.memo.delete("addresses");
      return { customerAddress: result.address ? addressRowNode(result.address) : null, userErrors: userErrors(result.errors) };
    },
    customerAddressDelete: async (_p, { addressId }: { addressId: string }, ctx) => {
      const legacyId = addressIdOf(addressId);
      if (legacyId === null) return { deletedAddressId: null, userErrors: ADDRESS_NOT_FOUND };
      const result = await deleteAddress(ctx.db, ctx.principal.orgId, ctx.principal.customerId, legacyId, now(ctx));
      ctx.memo.delete("addresses");
      return { deletedAddressId: result.deletedId === undefined ? null : `${gid("CustomerAddress", result.deletedId)}?model_name=CustomerAddress`, userErrors: userErrors(result.errors) };
    },
    customerUpdate: async (_p, { input }: { input: { firstName?: string | null; lastName?: string | null } }, ctx) => {
      const result = await updateProfile(ctx.db, ctx.principal.orgId, ctx.principal.customerId, input ?? {}, now(ctx));
      ctx.memo.delete("customer");
      const customer = await loadCustomer(ctx);
      return { customer: result.errors.length || !customer ? null : customerNode(ctx, customer), userErrors: userErrors(result.errors) };
    },
    customerEmailMarketingSubscribe: (_p, _a, ctx) => setConsent(ctx, "subscribed"),
    customerEmailMarketingOptIn: (_p, _a, ctx) => setConsent(ctx, "subscribed", true),
    customerEmailMarketingUnsubscribe: (_p, _a, ctx) => setConsent(ctx, "unsubscribed"),
    orderRequestReturn: async (
      _p,
      { orderId, requestedLineItems }: { orderId: string; requestedLineItems: { lineItemId: string; quantity: number; customerNote?: string | null; returnReasonDefinitionId?: string | null }[] },
      ctx,
    ) => {
      const parsed = parseGid(plainId(orderId));
      if (parsed?.type !== "Order") {
        return { return: null, userErrors: [{ code: "NOT_FOUND", field: ["orderId"], message: "Order not found" }] };
      }
      const row = await loadOrder(ctx, BigInt(parsed.id));
      if (!row) {
        return { return: null, userErrors: [{ code: "NOT_FOUND", field: ["orderId"], message: "Order not found" }] };
      }
      // The reason the customer chose; none given is unknown, not "other".
      const reasons: string[] = [];
      for (const [index, item] of (requestedLineItems ?? []).entries()) {
        const chosen = item.returnReasonDefinitionId == null ? "unknown" : reasonOfDefinitionId(item.returnReasonDefinitionId);
        if (!chosen) {
          return { return: null, userErrors: [{ code: "INVALID", field: ["requestedLineItems", String(index), "returnReasonDefinitionId"], message: "That return reason does not exist" }] };
        }
        reasons.push(chosen.toUpperCase());
      }
      try {
        const plan = parseRequestBody(
          row.id,
          {
            returnLineItems: (requestedLineItems ?? []).map((item, index) => ({
              lineItemId: item.lineItemId,
              quantity: item.quantity,
              returnReason: reasons[index],
              customerNote: item.customerNote ?? null,
            })),
          },
          { allowIgnorePolicy: false, source: "customer_portal" },
        );
        plan.accountCustomerId = ctx.principal.customerId;
        const created = await withTx(ctx.db, (tx) => requestReturn(tx, ctx.principal.orgId, plan, "customer", now(ctx)), { orgId: ctx.principal.orgId });
        const [entries, discounts] = await Promise.all([orderLinesForAccount(ctx, row), orderDiscountsForAccount(ctx, row)]);
        return { return: returnNode(row, created.return, entries, discounts), userErrors: [] };
      } catch (err) {
        if (err instanceof UserError) {
          const code = err.code === "NOT_FOUND" ? "NOT_FOUND" : "INVALID";
          const field = err.field?.map((key) => key === "returnLineItems" ? "requestedLineItems" : key) ?? [];
          return { return: null, userErrors: [{ code, field, message: err.message }] };
        }
        throw err;
      }
    },
    // Subscriptions: a customer cancels, pauses, resumes, skips or restores a cycle on their own subscription (each one a governed action).
    ...subscriptionMutations,
  },
  // Image.url(transform:) and transformedSrc(...) through the shop's image transform, as in the Storefront API.
  Image: imageUrlResolvers<AccountCtx>((ctx) => shopImageTransform(ctx.db, ctx.principal.orgId)),
};

const CUSTOMER_ACCOUNT_SCHEMA_SDL_URL = new URL("./customer-account.schema.graphql", import.meta.url);

/** Builds a fresh unattached Customer Account GraphQL schema from the committed zero-prose SDL contract. */
export function loadCustomerAccountSchema(): GraphQLSchema {
  return buildGraphqlSchema(readFileSync(CUSTOMER_ACCOUNT_SCHEMA_SDL_URL, "utf8"), { assumeValid: true, assumeValidSDL: true });
}

let schemaPromise: Promise<GraphQLSchema> | undefined;

/** The executable schema, built once per process. Exported for tests that validate documents against it. */
export function customerAccountSchema(): Promise<GraphQLSchema> {
  return schemaPromise ??= Promise.resolve().then(() => {
    const schema = extendSchema(loadCustomerAccountSchema(), parse(`
      extend enum UserErrorsCustomerAddressUserErrorsCode { ZONE_CODE_NOT_VALID }
    `));
    for (const [typeName, fields] of Object.entries(customerAccountResolvers)) {
      const type = schema.getType(typeName);
      if (!isObjectType(type)) throw new Error(`Resolver map names ${typeName}, which is not an object type in the Customer Account schema`);
      for (const [fieldName, resolve] of Object.entries(fields)) {
        const field = type.getFields()[fieldName];
        if (!field) throw new Error(`Resolver map names ${typeName}.${fieldName}, which is not in the Customer Account schema`);
        field.resolve = resolve as never;
      }
    }
    rejectUnsupportedRoots(schema);
    countListValues(schema, MAX_LIST_VALUES.customer, fieldResolver);
    limitRootLookups(schema, fieldResolver);
    return schema;
  });
}

const unauthorized = () => ({ errors: [{ message: "Unauthorized", extensions: { code: "UNAUTHORIZED" } }] });

export function customerAccountRoutes(db: Db, deps: CustomerDeps, limiter: LimiterFactory = makeLimiter): Hono {
  const app = new Hono();
  const perSession = limiter({ name: "customer-account-graphql", max: 120, windowMs: 60_000, now: () => deps.now().getTime() });
  app.use("*", orgScope());
  app.post("/:shopId{[0-9]{1,18}}/account/customer/api/:version/graphql", async (c) => {
    const unsupported = unsupportedVersion(c);
    if (unsupported) return unsupported;
    c.header("Cache-Control", "no-store");
    if (!deps.secret) return c.json({ errors: [{ message: deps.problem ?? "Customer accounts are not configured", extensions: { code: "SERVICE_UNAVAILABLE" } }] }, 503);
    const authorization = c.req.header("authorization") ?? "";
    const token = authorization.replace(/^Bearer\s+/i, "").trim();
    const principal = await resolveByCustomerSession(db, token, deps.now());
    if (!principal) return c.json(unauthorized(), 401, { "WWW-Authenticate": "Bearer" });
    bindOrg(principal.orgId);
    // A token granted sign-in only (no customer-account-api:full) is a real session, but it opens nothing here (M8).
    if (!principal.scope.split(" ").includes(ACCOUNT_SCOPE)) return c.json({ errors: [{ message: "Forbidden: this token was not granted customer-account-api:full", extensions: { code: "FORBIDDEN" } }] }, 403);
    const wait = await perSession.consume(`${principal.orgId}:${principal.sessionId}`);
    if (wait > 0) {
      return c.json({ errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] }, 429, { "Retry-After": String(wait), "Cache-Control": "no-store" });
    }

    const raw = await readBounded(c.req.raw);
    if (raw === null) return c.json({ errors: [{ message: "Request body is too large", extensions: { code: "PAYLOAD_TOO_LARGE" } }] }, 413);
    const body = (() => { try { return JSON.parse(raw); } catch { return null; } })() as { query?: unknown; variables?: Record<string, unknown>; operationName?: string | null } | null;
    if (!body || typeof body.query !== "string" || !body.query.trim()) return c.json({ errors: [{ message: "A query attribute must be specified and must be a string." }] }, 400);
    const schema = await customerAccountSchema();
    let checked;
    try { checked = checkedDocument(schema, body.query); } catch (e) { return c.json({ errors: [clientQueryError(e as never, "GRAPHQL_PARSE_FAILED")] }); }
    const { document, invalid } = checked;
    if (invalid.length) return c.json({ errors: invalid.map((e) => clientQueryError(e, "GRAPHQL_VALIDATION_FAILED")) });

    const outOfRange = argumentLimitError(schema, document, body.operationName ?? null, body.variables ?? {});
    if (outOfRange) return c.json({ errors: [outOfRange] });
    const tooBig = budgetError(budgetOf(schema, document, body.operationName ?? null, body.variables ?? {}), "customer");
    if (tooBig) return c.json({ errors: [tooBig] });

    const ctx: AccountCtx = { db, deps, secret: requireSecret(deps), principal, memo: new Map() };
    const operationName = body.operationName ?? null;
    const execute = () => experimentalExecuteIncrementally({
      schema, document, variableValues: body.variables ?? {}, operationName, contextValue: ctx, fieldResolver,
    });
    const result = await (getOperationAST(document, operationName)?.operation === "query"
      ? withReadOnlyOrgTx(db, principal.orgId, execute)
      : execute());
    if ("initialResult" in result) return c.json({ errors: [{ message: "@defer and @stream are not supported" }] });
    const overCount = listValuesError(ctx, MAX_LIST_VALUES.customer, document, body.operationName ?? null);
    if (overCount) return c.json({ errors: [overCount] });
    const answer = safeGraphqlResult(result);
    const tooLarge = responseSizeError(answer, document, body.operationName ?? null);
    return c.json(tooLarge ? { errors: [tooLarge] } : answer);
  });
  return app;
}
