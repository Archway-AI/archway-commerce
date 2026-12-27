// Subscription contracts and their billing attempts in the Admin GraphQL API (CORE-SUB-1). The contract's own fields come from the projection the
// Customer Account API uses (src/subscriptions/customer-api.ts contractView), so both APIs show the same data; this file adds what only staff and
// apps read: the customer, the origin order, the delivery method, the renewal orders and the billing attempts.
import { and, asc, eq, gte, inArray, isNotNull, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { contractApp } from "./apps.ts";
import { ordersCutoff } from "../apps/guard.ts";
import { customerPaymentMethods, customers, media, orders, paymentConsents, products, sellingPlans, subscriptionBillingAttempts, subscriptionContracts, subscriptionCycleChargeAttempts, subscriptionCycleCharges, variants } from "../db/schema.ts";
import { iso, money } from "../format.ts";
import { shippingKindOf } from "../fulfillment/local-delivery.ts";
import { attemptErrorCode } from "../subscriptions/billing-errors.ts";
import { claimTakes, ownerIndex } from "../subscriptions/cycle-charges.ts";
import { appliesToAll, contractDiscounts, discountValue } from "../subscriptions/discounts.ts";
import type { SubscriptionDiscountRow } from "../subscriptions/discounts.ts";
import { contractView } from "../subscriptions/customer-api.ts";
import { contractLineIds } from "../subscriptions/drafts.ts";
import { contractShipping, type ContractRow } from "../subscriptions/contracts.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { once } from "./context.ts";
import { adminGid, derivedLegacyId, parseTypedGid } from "./gids.ts";
import { emptyConnection, paginate, paginateInSql } from "./paging.ts";
import type { PageArgs, PageSort } from "./paging.ts";
import { customerNode, mailingAddressNode, mediaNode, orderNode } from "./queries.ts";
import { evalSearch, matchDate, matchId, matchText, parseSearchQuery, searchId } from "./search.ts";
import type { SearchExpr } from "./search.ts";
import { contractAttributes } from "../subscriptions/custom-attributes.ts";

type AttemptRow = typeof subscriptionBillingAttempts.$inferSelect;
type SearchArgs = PageArgs & { query?: string | null; sortKey?: string | null };

/**
 * One value per key, read once per request. The keys asked for in the same turn of the event loop (the contracts of a page, each resolving its lines)
 * are read together by one `fetch`, so a page costs one query, not one per row, and no query reads rows nobody asked for.
 */
function batched<V>(ctx: AdminGraphqlCtx, name: string, key: string, fetch: (keys: string[]) => Promise<Map<string, V>>): Promise<V | undefined> {
  return once(ctx, `${name}:${key}`, () => {
    const slot = `${name}:pending-batch`;
    let batch = ctx.memo.get(slot) as unknown as { keys: string[]; rows: Promise<Map<string, V>> } | undefined;
    if (!batch) {
      const keys: string[] = [];
      const rows = new Promise<void>((resolve) => setImmediate(resolve)).then(() => {
        ctx.memo.delete(slot);
        return fetch(keys);
      });
      batch = { keys, rows };
      ctx.memo.set(slot, batch as unknown as Promise<unknown>);
    }
    batch.keys.push(key);
    return batch.rows.then((m) => m.get(key));
  });
}

/** App id of the calling app credential, or null for a person/admin token. */
const readerAppId = (ctx: AdminGraphqlCtx): string | null => ctx.credential.app?.appId ?? null;

/** Whether the calling credential may read this subscription contract: a person/admin reads any, an app reads only its own. */
export const canReadContract = (ctx: AdminGraphqlCtx, c: Pick<ContractRow, "appId">): boolean =>
  !ctx.credential.app || c.appId === ctx.credential.app.appId;

/** A contract of the shop by its id, by the primary key (org_id, id): the contracts asked for together are read in one query. */
const contractById = async (ctx: AdminGraphqlCtx, id: string) => (await batched(ctx, "subscription-contract", id, async (ids) => {
  const t = subscriptionContracts;
  const rows = await ctx.db.select().from(t).where(and(eq(t.orgId, ctx.orgId), inArray(t.id, ids)));
  return new Map(rows.map((r) => [r.id, r]));
})) ?? null;

/** A contract of the shop by its legacy id, by the unique index (org_id, legacy_id). */
const contractByLegacyId = (ctx: AdminGraphqlCtx, legacyId: bigint) => once(ctx, `subscription-contract-legacy:${legacyId}`, async () => {
  const t = subscriptionContracts;
  return (await ctx.db.select().from(t).where(and(eq(t.orgId, ctx.orgId), eq(t.legacyId, legacyId))).limit(1))[0] ?? null;
});


/**
 * A billing attempt as the Admin API shows it. An attempt made from Stripe's invoice event is keyed by that invoice. A cycle claimed with
 * subscriptionBillingAttemptCreate is shown as its claim: its id and the caller's key, with the outcome of its invoice's events once they come (a paid
 * invoice's success before a failure Stripe retried past), or at once the decline Stripe answered the pay call with. The invoice's event attempts are
 * shown only through the claim.
 */
export type ShownAttempt = {
  id: string; contractId: string; key: string; createdAt: Date; originTime: Date | null; outcome: AttemptRow | undefined;
  declined: { code: string; declineCode: string | null; message: string | null } | null;
};

type ClaimRow = typeof subscriptionCycleCharges.$inferSelect;
type RetryRow = typeof subscriptionCycleChargeAttempts.$inferSelect;

/**
 * The attempts shown, from the rows: invoice event attempts no claim takes, then each claim and its retries, with the outcome of the event attempts
 * each one owns. ownerOf maps an event attempt a claim takes to the id of the attempt shown for it.
 */
export function shownAttemptList(attempts: readonly AttemptRow[], claims: readonly ClaimRow[], retries: readonly RetryRow[]) {
  // One pass each, keyed by (contract, Stripe invoice): a claim holds one cycle's invoice, so at most one claim can take an event attempt.
  const invoiceKey = (contractId: string, invoiceId: string) => `${contractId}\u0000${invoiceId}`;
  const claimOf = new Map<string, ClaimRow>();
  for (const r of claims) if (r.stripeInvoiceId !== null) claimOf.set(invoiceKey(r.contractId, r.stripeInvoiceId), r);
  const mitClaims = new Map(claims.filter((r) => r.billingEngine === "archway_mit").map((r) => [r.id, r]));
  const mineOf = new Map<string, (ClaimRow | RetryRow)[]>(claims.map((r) => [r.id, [r]]));
  for (const x of [...retries].sort((a, b) => a.attemptNumber - b.attemptNumber)) mineOf.get(x.claimId)?.push(x);
  const owned = new Map<string, AttemptRow[]>();
  // An invoice event's attempt that a claim takes is shown through the claim's attempt it belongs to (the claim, or a retry of it): its outcome.
  const ownerOf = new Map<string, string>();
  const shown: ShownAttempt[] = [];
  for (const a of attempts) {
    const claim = a.cycleChargeId ? mitClaims.get(a.cycleChargeId) : a.stripeInvoiceId === null ? undefined : claimOf.get(invoiceKey(a.contractId, a.stripeInvoiceId));
    if (!claim || !claimTakes(claim, a)) {
      shown.push({ id: a.id, contractId: a.contractId, key: a.stripeInvoiceId ?? a.eventId, createdAt: a.createdAt, originTime: null, outcome: a, declined: null });
      continue;
    }
    const mine = mineOf.get(claim.id)!;
    const owner = mine[ownerIndex(mine, a)].id;
    ownerOf.set(a.id, owner);
    owned.set(owner, [...owned.get(owner) ?? [], a]);
  }
  for (const r of claims) {
    for (const m of mineOf.get(r.id)!) {
      const own = owned.get(m.id) ?? [];
      shown.push({
        id: m.id, contractId: r.contractId, key: m.idempotencyKey, createdAt: m.createdAt, originTime: m.originTime,
        outcome: own.find((a) => a.status === "success") ?? own.at(-1),
        declined: m.payErrorCode ? { code: m.payErrorCode, declineCode: m.payDeclineCode, message: m.payErrorMessage } : null,
      });
    }
  }
  return { list: shown.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)), ownerOf };
}

/** The shop's attempts shown, or one contract's: a contract's list and a lookup by id load only that contract's rows. An app sees only its own contracts' attempts. */
const shownAttempts = (ctx: AdminGraphqlCtx, contractId: string | null) => {
  const appId = contractId ? null : readerAppId(ctx);
  return once(ctx, `subscription-billing-attempts-shown:${appId ?? "all"}:${contractId ?? "*"}`, async () => {
    const a = subscriptionBillingAttempts, s = subscriptionCycleCharges, r = subscriptionCycleChargeAttempts;
    let contractScope: { a?: SQL; s?: SQL; r?: SQL } = {};
    if (contractId) {
      contractScope = { a: eq(a.contractId, contractId), s: eq(s.contractId, contractId), r: eq(r.contractId, contractId) };
    } else if (appId) {
      const own = await ctx.db.select({ id: subscriptionContracts.id }).from(subscriptionContracts)
        .where(and(eq(subscriptionContracts.orgId, ctx.orgId), eq(subscriptionContracts.appId, appId)));
      if (!own.length) return { list: [] as ShownAttempt[], ownerOf: new Map<string, string>() };
      const ids = own.map((row) => row.id);
      contractScope = { a: inArray(a.contractId, ids), s: inArray(s.contractId, ids), r: inArray(r.contractId, ids) };
    }
    const [attempts, claims, retries] = await Promise.all([
      ctx.db.select().from(a).where(and(eq(a.orgId, ctx.orgId), contractScope.a)).orderBy(asc(a.createdAt), asc(a.id)),
      ctx.db.select().from(s).where(and(eq(s.orgId, ctx.orgId), contractScope.s)),
      ctx.db.select().from(r).where(and(eq(r.orgId, ctx.orgId), contractScope.r)),
    ]);
    return shownAttemptList(attempts, claims, retries);
  });
};

/** The contract of an attempt shown or held under this id: an invoice event's attempt, a claim or a retry. */
async function contractOfAttemptId(ctx: AdminGraphqlCtx, id: string): Promise<string | null> {
  const a = subscriptionBillingAttempts, s = subscriptionCycleCharges, r = subscriptionCycleChargeAttempts;
  const [row] = await ctx.db.select({ contractId: a.contractId }).from(a).where(and(eq(a.orgId, ctx.orgId), eq(a.id, id)))
    .union(ctx.db.select({ contractId: s.contractId }).from(s).where(and(eq(s.orgId, ctx.orgId), eq(s.id, id))))
    .union(ctx.db.select({ contractId: r.contractId }).from(r).where(and(eq(r.orgId, ctx.orgId), eq(r.id, id))));
  return row?.contractId ?? null;
}

/** The attempt shown under this id: a claim's, a retry's or an attempt's own, or for an invoice's event attempt that a claim takes, the attempt it belongs to. */
export async function findShownAttempt(ctx: AdminGraphqlCtx, id: string): Promise<ShownAttempt | null> {
  const contractId = await contractOfAttemptId(ctx, id);
  if (!contractId) return null;
  const { list, ownerOf } = await shownAttempts(ctx, contractId);
  const shownId = ownerOf.get(id) ?? id;
  return list.find((s) => s.id === shownId) ?? null;
}

/** Like findShownAttempt, but returns null when a calling app does not own the attempt's contract. */
export async function findReadableShownAttempt(ctx: AdminGraphqlCtx, id: string): Promise<ShownAttempt | null> {
  const contractId = await contractOfAttemptId(ctx, id);
  if (!contractId) return null;
  const c = await contractById(ctx, contractId);
  if (!c || !canReadContract(ctx, c)) return null;
  const { list, ownerOf } = await shownAttempts(ctx, contractId);
  const shownId = ownerOf.get(id) ?? id;
  return list.find((s) => s.id === shownId) ?? null;
}

/** A shown attempt's Shopify error code: its outcome's, else the decline the pay call was answered with. */
const shownErrorCode = (s: ShownAttempt) => s.outcome ? attemptErrorCode(s.outcome)
  : s.declined ? attemptErrorCode({ status: "failure", errorCode: s.declined.code, declineCode: s.declined.declineCode }) : null;

const loadOrder = (ctx: AdminGraphqlCtx, id: string) => once(ctx, `order:${id}`, async () =>
  (await ctx.db.select().from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.id, id))))[0] ?? null);
/** The order as a node, or null when the caller may not see it: an app without read_all_orders sees the last 60 days of orders only (apps/guard.ts). */
async function visibleOrderNode(ctx: AdminGraphqlCtx, id: string) {
  const o = await loadOrder(ctx, id);
  const since = ordersCutoff(ctx.credential);
  return o && !(since && o.createdAt < since) ? orderNode(ctx, o) : null;
}

/** The legacy id of a variant, product or selling plan of a contract line: the ids a request asks for together are read in one query per table. */
const catalogLegacyId = (ctx: AdminGraphqlCtx, table: typeof variants | typeof products | typeof sellingPlans, name: string, id: string) =>
  batched(ctx, `subscription-catalog-${name}`, id, async (ids) => {
    const rows: { id: string; legacyId: bigint }[] = await ctx.db.select({ id: table.id, legacyId: table.legacyId }).from(table)
      .where(and(eq(table.orgId, ctx.orgId), inArray(table.id, ids)));
    return new Map(rows.map((r) => [r.id, r.legacyId]));
  });

/** The image is live catalog data. Only fetch it for selected lines and readers with product access. */
async function variantImage(ctx: AdminGraphqlCtx, line: ContractRow["lines"][number]) {
  if (ctx.credential.app && !ctx.credential.app.scopes.has("read_products")) return null;
  const row = await batched(ctx, "subscription-variant-image", line.variantId, async (ids) => {
    const rows = await ctx.db.select({ id: variants.id, productId: variants.productId, media, createdAt: products.createdAt })
      .from(variants)
      .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
      .innerJoin(media, and(eq(media.orgId, variants.orgId), eq(media.productId, variants.productId), eq(media.id, variants.mediaId)))
      .where(and(eq(variants.orgId, ctx.orgId), inArray(variants.id, ids)));
    return new Map(rows.map((r) => [r.id, r]));
  });
  return row?.productId === line.productId ? mediaNode(row.media, row.createdAt).preview.image : null;
}

/** A contract's lines as SubscriptionLine nodes. */
async function lineNodes(ctx: AdminGraphqlCtx, c: ContractRow) {
  const ids = await Promise.all(c.lines.map((l) => Promise.all([
    catalogLegacyId(ctx, variants, "variant", l.variantId), catalogLegacyId(ctx, products, "product", l.productId),
    catalogLegacyId(ctx, sellingPlans, "plan", l.sellingPlanId),
  ])));
  return contractView(c).lineNodes.map((n, i) => {
    const [variant, product, plan] = ids[i];
    return {
      ...n, variantId: variant === undefined ? null : adminGid("ProductVariant", variant), productId: product === undefined ? null : adminGid("Product", product),
      sellingPlanId: plan === undefined ? null : adminGid("SellingPlan", plan),
      variantImage: () => variantImage(ctx, c.lines[i]),
      // The stored unit price already includes the plan adjustment. Native renewals repeat it
      // every cycle. Contract discount codes are accounted for separately.
      pricingPolicy: { basePrice: n.currentPrice, cycleDiscounts: [] },
    };
  });
}

/** A contract's lines as a SubscriptionLine connection, or the one line with this id. */
export const linesConnection = (ctx: AdminGraphqlCtx, c: ContractRow) => async (args: PageArgs) =>
  paginate("SubscriptionLine", await lineNodes(ctx, c), (n) => n.id, args);
export const lineNode = async (ctx: AdminGraphqlCtx, c: ContractRow, id: string) =>
  (await lineNodes(ctx, c)).find((n) => n.id === id) ?? null;

/** Checkout contracts inherit the origin's shipping details until a draft overrides them. */
async function deliveryMethod(ctx: AdminGraphqlCtx, c: ContractRow) {
  const origin = c.originOrderId ? await loadOrder(ctx, c.originOrderId) : null;
  const since = ordersCutoff(ctx.credential);
  if (c.originOrderId && (!origin || origin.customerId !== c.customerId || (since && origin.createdAt < since))) return null;
  const { address, title, originMethod } = contractShipping(c, origin);
  // Use the same rate classification as the renewal destination check. Pickup can have
  // no address, or a leftover checkout address that must never become a destination.
  const kind = originMethod?.rateId ? shippingKindOf({ id: originMethod.rateId, kind: originMethod.kind ?? "flat" }) : originMethod?.kind;
  const visibleTitle = ctx.canReadPii ? title : null;
  const option = { title: visibleTitle, presentmentTitle: visibleTitle };
  if (kind === "pickup") return { __typename: "SubscriptionDeliveryMethodPickup", pickupOption: option };
  if (!address) return null;
  // Both address fields are required. Keep the opaque id but withhold the whole
  // address (including country) and free-form delivery title without PII access.
  const id = derivedLegacyId(`subscription-ship:${c.id}`);
  const destination = ctx.canReadPii ? mailingAddressNode(address, id) : { id: adminGid("MailingAddress", id), coordinatesValidated: false };
  if (kind === "local_delivery") return { __typename: "SubscriptionDeliveryMethodLocalDelivery", address: destination, localDeliveryOption: option };
  return {
    __typename: "SubscriptionDeliveryMethodShipping",
    address: destination,
    shippingOption: { ...option, code: null, description: null },
  };
}

/**
 * A discount code on a contract or a draft, as Shopify's SubscriptionDiscount: a code a draft applied and has not committed is a
 * SubscriptionAppliedCodeDiscount; on the contract it is a SubscriptionManualDiscount of type CODE_DISCOUNT, with its cycle limit and the cycles it
 * discounted. `c`: the contract (or the contract a draft would leave) whose lines it applies to.
 */
export function discountNode(ctx: AdminGraphqlCtx, c: ContractRow, d: SubscriptionDiscountRow) {
  if (d.status === "pending") {
    return { __typename: "SubscriptionAppliedCodeDiscount", id: adminGid("SubscriptionAppliedCodeDiscount", d.id), redeemCode: d.code, createdAt: iso(d.createdAt), rejectionReason: null };
  }
  const value = discountValue(d);
  const entitled = new Set(d.allocations.map((a) => a.lineId));
  const ids = contractLineIds(c);
  return {
    __typename: "SubscriptionManualDiscount", id: adminGid("SubscriptionManualDiscount", d.id), createdAt: iso(d.committedAt ?? d.createdAt), title: d.code,
    type: "CODE_DISCOUNT", targetType: "LINE_ITEM", recurringCycleLimit: d.recurringCycleLimit, usageCount: d.usageCount, rejectionReason: null,
    value: value.kind === "percentage"
      ? { __typename: "SubscriptionDiscountPercentageValue", percentage: value.percentage }
      : { __typename: "SubscriptionDiscountFixedAmountValue", amount: money(value.amountMinor, value.currency), appliesOnEachItem: false },
    entitledLines: { all: appliesToAll(d), lines: linesConnection(ctx, { ...c, lines: c.lines.filter((_, i) => entitled.has(ids[i])) }) },
  };
}

export function contractNode(ctx: AdminGraphqlCtx, c: ContractRow) {
  const { lineNodes: _lines, ...view } = contractView(c);
  return {
    ...view,
    app: () => contractApp(ctx, c.appId),
    // The Admin API counts a policy's interval with an Int where the Customer Account API uses a Count.
    billingPolicy: { interval: c.billingInterval, intervalCount: c.billingIntervalCount, minCycles: null, maxCycles: null, anchors: [] },
    deliveryPolicy: { interval: c.deliveryInterval, intervalCount: c.deliveryIntervalCount, anchors: [] },
    lines: linesConnection(ctx, c),
    // Each renewal order's attributes: the contract's own, or, on a contract made before db/0789, its origin order's.
    customAttributes: () => contractAttributes(ctx.db, c),
    discounts: async (args: PageArgs) => paginate("SubscriptionDiscount", await contractDiscounts(ctx.db, ctx.orgId, c.id), (d) => d.id, args, (d) => discountNode(ctx, c, d)),
    deliveryMethod: () => deliveryMethod(ctx, c),
    customer: async () => {
      const [row] = await ctx.db.select().from(customers).where(and(eq(customers.orgId, ctx.orgId), eq(customers.id, c.customerId)));
      return row ? customerNode(ctx, row) : null;
    },
    originOrder: async () => c.originOrderId ? visibleOrderNode(ctx, c.originOrderId) : null,
    // Merchant-billed contracts reference the saved card directly. Stripe Billing uses its customer and method pair.
    customerPaymentMethod: async (args: { showRevoked?: boolean | null }) => {
      const t = customerPaymentMethods;
      const key = c.billingEngine === "archway_mit"
        ? c.customerPaymentMethodId && eq(t.id, c.customerPaymentMethodId)
        : c.stripeCustomerId && c.stripePaymentMethodId && and(eq(t.stripeCustomerId, c.stripeCustomerId), eq(t.stripePaymentMethodId, c.stripePaymentMethodId));
      if (!key) return null;
      const [card] = await ctx.db.select().from(t).where(and(eq(t.orgId, ctx.orgId), eq(t.customerId, c.customerId), key));
      return card && (!card.revokedAt || args.showRevoked) ? paymentMethodNode(ctx, card) : null;
    },
    orders: async (args: PageArgs) => {
      const since = ordersCutoff(ctx.credential);
      const rows = await ctx.db.select().from(orders).where(and(eq(orders.orgId, ctx.orgId), eq(orders.subscriptionContractId, c.id), since ? gte(orders.createdAt, since) : undefined)).orderBy(asc(orders.legacyId));
      return paginate("Order", rows, (o) => String(o.legacyId), args, (o) => orderNode(ctx, o));
    },
    billingAttempts: async (args: PageArgs) => {
      const rows = (await shownAttempts(ctx, c.id)).list;
      return paginate("SubscriptionBillingAttempt", rows, (a) => a.id, args, (a) => attemptNode(ctx, a));
    },
  };
}

export function attemptNode(ctx: AdminGraphqlCtx, s: ShownAttempt) {
  const a = s.outcome?.status === "dispatching" ? undefined : s.outcome;
  return {
    __typename: "SubscriptionBillingAttempt",
    id: adminGid("SubscriptionBillingAttempt", s.id),
    // An attempt made from Stripe's invoice event is keyed by that invoice: the same invoice is one attempt however often it is announced.
    idempotencyKey: s.key,
    // A claimed cycle is ready once Stripe has said how its invoice went, or has declined the pay call.
    ready: a !== undefined || s.declined !== null,
    createdAt: iso(s.createdAt),
    completedAt: a ? iso(a.attemptedAt) : null,
    originTime: s.originTime ? iso(s.originTime) : null,
    errorCode: shownErrorCode(s),
    errorMessage: a ? (a.status === "success" ? null : a.errorMessage) : s.declined?.message ?? null,
    nextActionUrl: null,
    paymentGroupId: null,
    paymentSessionId: null,
    respectInventoryPolicy: true,
    order: async () => a?.orderId ? visibleOrderNode(ctx, a.orderId) : null,
    subscriptionContract: async () => {
      const c = await contractById(ctx, s.contractId);
      return c && canReadContract(ctx, c) ? contractNode(ctx, c) : null;
    },
  };
}

const byLegacyId = (a: ContractRow, b: ContractRow) => (a.legacyId < b.legacyId ? -1 : a.legacyId > b.legacyId ? 1 : 0);
const CONTRACT_SORTS: Record<string, (a: ContractRow, b: ContractRow) => number> = {
  CREATED_AT: (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
  UPDATED_AT: (a, b) => a.updatedAt.getTime() - b.updatedAt.getTime(),
  STATUS: (a, b) => a.status.localeCompare(b.status),
  ID: byLegacyId,
};

/** Shopify's search terms for contracts: `id`, `status`, `created_at`, `updated_at`, `last_billing_attempt_error_type`; a bare word is a status. */
function filterContracts(rows: ContractRow[], expr: SearchExpr | null) {
  if (!expr) return rows;
  return rows.filter((c) => evalSearch(expr, c, (item, field, op, value, prefix) => {
    if (field === "id") return matchId(item.legacyId, item.id, value, "SubscriptionContract");
    if (field === "status") return matchText(item.status, value, prefix, true);
    if (field === "created_at") return matchDate(item.createdAt, op, value);
    if (field === "updated_at") return matchDate(item.updatedAt, op, value);
    if (field === "last_billing_attempt_error_type") return matchText(item.lastBillingError ? "payment_error" : null, value, prefix, true);
    return false;
  }, (item, value, prefix) => matchText(item.status, value, prefix, true)));
}

// The statuses db/0012 allows. A status outside them (one added later) is never ruled out in SQL: filterContracts decides it.
const CONTRACT_STATUSES = ["active", "paused", "cancelled", "expired", "failed"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A SQL condition every contract the search expression matches meets, or undefined when there is none to give. It only narrows what is read:
 * filterContracts still decides each row, so it may let through rows the search rules out but never rules out a row the search matches.
 */
function contractPrefilter(expr: SearchExpr): SQL | undefined {
  const t = subscriptionContracts;
  const statuses = (value: string, prefix: boolean) => {
    const matched = CONTRACT_STATUSES.filter((s) => matchText(s, value, prefix, true));
    return or(matched.length ? inArray(t.status, matched) : undefined, notInArray(t.status, [...CONTRACT_STATUSES]));
  };
  // matchDate compares whole milliseconds; the column keeps microseconds. Each bound below holds a row whose millisecond the search matches.
  const dates = (column: typeof t.createdAt, op: string, raw: string) => {
    const bareDay = /^\d{4}-\d{2}-\d{2}$/.test(raw);
    const start = new Date(bareDay ? `${raw}T00:00:00.000Z` : raw);
    const end = new Date(bareDay ? `${raw}T23:59:59.999Z` : raw);
    if (Number.isNaN(start.getTime())) return sql`false`;
    const after = (ms: number) => gte(column, new Date(ms));
    const before = (ms: number) => lt(column, new Date(ms));
    switch (op) {
      case "=": return bareDay ? and(after(start.getTime()), before(end.getTime() + 1)) : and(after(start.getTime()), before(start.getTime() + 1));
      case ">": return after(end.getTime() + 1);
      case ">=": return after(start.getTime());
      case "<": return before(start.getTime());
      case "<=": return before(end.getTime() + 1);
    }
    return undefined;
  };
  switch (expr.kind) {
    case "term": return statuses(expr.value, expr.prefix);
    case "and": {
      const parts = [contractPrefilter(expr.left), contractPrefilter(expr.right)].filter((p) => p !== undefined);
      return parts.length ? and(...parts) : undefined;
    }
    case "or": {
      const left = contractPrefilter(expr.left), right = contractPrefilter(expr.right);
      return left && right ? or(left, right) : undefined;
    }
    case "not": return undefined;
    case "field":
      switch (expr.field) {
        case "status": return statuses(expr.value, expr.prefix);
        case "id": {
          const suffix = searchId(expr.value, "SubscriptionContract");
          const legacy = /^(?:0|-?[1-9]\d{0,18})$/.test(suffix) && BigInt.asIntN(64, BigInt(suffix)) === BigInt(suffix) ? eq(t.legacyId, BigInt(suffix)) : undefined;
          const uuid = UUID.test(suffix) ? eq(t.id, suffix.toLowerCase()) : undefined;
          return legacy || uuid ? or(legacy, uuid) : sql`false`;
        }
        case "created_at": return dates(t.createdAt, expr.op, expr.value);
        case "updated_at": return dates(t.updatedAt, expr.op, expr.value);
        case "last_billing_attempt_error_type": return matchText("payment_error", expr.value, expr.prefix, true) ? isNotNull(t.lastBillingError) : sql`false`;
        default: return sql`false`;
      }
  }
}

const atMillisecond = (column: typeof subscriptionContracts.createdAt) => sql`date_trunc('milliseconds', ${column})`;
/** The sorts read a page at a time in SQL, in CONTRACT_SORTS' order: the JS Date of a timestamp keeps whole milliseconds, so ties within one are broken by the legacy id. */
const SQL_CONTRACT_SORTS: Record<string, PageSort> = {
  ID: { columns: [subscriptionContracts.legacyId] },
  CREATED_AT: { columns: [atMillisecond(subscriptionContracts.createdAt), subscriptionContracts.legacyId] },
  UPDATED_AT: { columns: [atMillisecond(subscriptionContracts.updatedAt), subscriptionContracts.legacyId] },
};

/**
 * A page of contracts, the shop's or one customer's. Without a search it is read a page at a time by (org_id, legacy_id) or the customer index; a
 * search, or the STATUS sort, reads the contracts its terms can match and filters, sorts and pages them here.
 */
export async function contractPage(ctx: AdminGraphqlCtx, args: SearchArgs, customerId?: string) {
  const t = subscriptionContracts;
  const appId = readerAppId(ctx);
  const scope = and(eq(t.orgId, ctx.orgId), customerId ? eq(t.customerId, customerId) : undefined, appId ? eq(t.appId, appId) : undefined) as SQL;
  const expr = parseSearchQuery(args.query);
  const sortKey = args.sortKey && CONTRACT_SORTS[args.sortKey] ? args.sortKey : "ID";
  const node = (c: ContractRow) => contractNode(ctx, c);
  // The cursor is looked for among the rows listed (the scope), as paginate looks for it in its list: one outside them is ignored.
  if (!expr && SQL_CONTRACT_SORTS[sortKey]) return paginateInSql(ctx.db, t, "SubscriptionContract", scope, scope, SQL_CONTRACT_SORTS[sortKey], args, node);
  const read = await ctx.db.select().from(t).where(and(scope, expr ? contractPrefilter(expr) : undefined)).orderBy(asc(t.legacyId));
  const rows = filterContracts(read, expr);
  const sort = CONTRACT_SORTS[sortKey];
  rows.sort((a, b) => sort(a, b) || byLegacyId(a, b));
  return paginate("SubscriptionContract", rows, (c) => String(c.legacyId), args, node);
}

/** Shopify's search terms for billing attempts: `id`, `created_at`, `error_code` (Shopify's enum value). */
function filterAttempts(rows: ShownAttempt[], query: string | null | undefined) {
  const expr = parseSearchQuery(query);
  if (!expr) return rows;
  return rows.filter((a) => evalSearch(expr, a, (item, field, op, value, prefix) => {
    if (field === "id") return matchId(null, item.id, value, "SubscriptionBillingAttempt");
    if (field === "created_at") return matchDate(item.createdAt, op, value);
    if (field === "error_code") return matchText(shownErrorCode(item), value, prefix, true);
    return false;
  }, () => false));
}

export async function findContract(ctx: AdminGraphqlCtx, id: string) {
  const parsed = parseTypedGid(id, "SubscriptionContract");
  if (!parsed) return null;
  // A uuid is found as written, as before: the rows read are keyed by the lower-case id Postgres returns.
  return parsed.kind === "legacy" ? contractByLegacyId(ctx, parsed.legacyId) : contractById(ctx, parsed.id);
}

/** Like findContract, but returns null when a calling app does not own the contract. */
export async function findReadableContract(ctx: AdminGraphqlCtx, id: string) {
  const c = await findContract(ctx, id);
  return c && canReadContract(ctx, c) ? c : null;
}

type PaymentMethodRow = typeof customerPaymentMethods.$inferSelect;

/** The customer a Customer node stands for: its gid carries the legacy id. */
const customerOf = (ctx: AdminGraphqlCtx, customerGid: string) => once(ctx, `customer-by-gid:${customerGid}`, async () => {
  const parsed = parseTypedGid(customerGid, "Customer");
  if (parsed?.kind !== "legacy") return null;
  return (await ctx.db.select().from(customers).where(and(eq(customers.orgId, ctx.orgId), eq(customers.legacyId, parsed.legacyId))))[0] ?? null;
});

/** Whether a card expires within two months: its last valid day (the end of its expiry month) is before the same moment two months from now. */
const expiresSoon = (month: number, year: number, now = new Date()) =>
  Date.UTC(year, month, 1) <= Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, now.getUTCDate(), now.getUTCHours(), now.getUTCMinutes(), now.getUTCSeconds());

export function paymentMethodNode(ctx: AdminGraphqlCtx, m: PaymentMethodRow) {
  return {
    __typename: "CustomerPaymentMethod",
    id: adminGid("CustomerPaymentMethod", m.id),
    createdAt: iso(m.createdAt),
    revokedAt: m.revokedAt ? iso(m.revokedAt) : null,
    revokedReason: m.revokedReason,
    instrument: {
      __typename: "CustomerCreditCard",
      brand: m.brand, lastDigits: m.last4, expiryMonth: m.expMonth, expiryYear: m.expYear, name: m.cardholderName ?? "",
      maskedNumber: `•••• •••• •••• ${m.last4}`, expiresSoon: expiresSoon(m.expMonth, m.expYear), isRevocable: true,
      // Stripe sends no first digits, no source and no virtual card number for a saved card.
      firstDigits: null, source: null, virtualLastDigits: null,
    },
    customer: async () => {
      const [row] = await ctx.db.select().from(customers).where(and(eq(customers.orgId, ctx.orgId), eq(customers.id, m.customerId)));
      return row ? customerNode(ctx, row) : null;
    },
    mandates: async (args: PageArgs) => {
      if (!m.consentId || !m.mitEligible || m.revokedAt) return emptyConnection();
      const t = paymentConsents;
      const rows = await ctx.db.select({ acceptedAt: t.acceptedAt }).from(t).where(and(
        eq(t.orgId, ctx.orgId), eq(t.id, m.consentId), eq(t.customerId, m.customerId),
        eq(t.scope, "mit"), isNull(t.revokedAt),
      ));
      // Archway's stored-card consent is general. It does not grant an order-specific mandate.
      return paginate("PaymentMandateResource", rows, () => m.id, args, row => ({
        id: adminGid("CustomerPaymentMethod", m.id), createdAt: iso(row.acceptedAt),
        resourceType: "CREDENTIAL_ON_FILE", resourceId: null,
      }));
    },
    // A customer may have several cards with the same provider.
    subscriptionContracts: async (args: PageArgs) => {
      const t = subscriptionContracts;
      const appId = readerAppId(ctx);
      const rows = await ctx.db.select().from(t).where(and(
        eq(t.orgId, ctx.orgId), eq(t.customerId, m.customerId), appId ? eq(t.appId, appId) : undefined,
        or(
          and(eq(t.billingEngine, "archway_mit"), eq(t.customerPaymentMethodId, m.id)),
          m.stripeCustomerId && m.stripePaymentMethodId ? and(eq(t.billingEngine, "stripe_billing"),
            eq(t.stripeCustomerId, m.stripeCustomerId), eq(t.stripePaymentMethodId, m.stripePaymentMethodId)) : undefined,
        ),
      ))
        .orderBy(asc(t.legacyId));
      return paginate("SubscriptionContract", rows, (c) => String(c.legacyId), args, (c) => contractNode(ctx, c));
    },
  };
}

/** Customer.paymentMethods and Customer.subscriptionContracts. The parent is a Customer node (queries.ts customerNode). */
export const customerSubscriptionResolvers: Record<string, (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown> = {
  paymentMethods: async (parent, args: PageArgs & { showRevoked?: boolean | null }, ctx) => {
    const customer = await customerOf(ctx, (parent as { id: string }).id);
    if (!customer) return emptyConnection();
    const t = customerPaymentMethods;
    const rows = await ctx.db.select().from(t).where(and(eq(t.orgId, ctx.orgId), eq(t.customerId, customer.id))).orderBy(asc(t.createdAt), asc(t.id));
    return paginate("CustomerPaymentMethod", rows.filter((m) => args.showRevoked || !m.revokedAt), (m) => m.id, args, (m) => paymentMethodNode(ctx, m));
  },
  subscriptionContracts: async (parent, args: PageArgs, ctx) => {
    const customer = await customerOf(ctx, (parent as { id: string }).id);
    return customer ? contractPage(ctx, args, customer.id) : emptyConnection();
  },
};

export const subscriptionQueryResolvers: Record<string, (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown> = {
  subscriptionContracts: (_p, args: SearchArgs, ctx) => contractPage(ctx, args),
  subscriptionContract: async (_p, { id }: { id: string }, ctx) => {
    const c = await findReadableContract(ctx, id);
    return c ? contractNode(ctx, c) : null;
  },
  subscriptionBillingAttempts: async (_p, args: SearchArgs, ctx) => {
    const rows = filterAttempts([...(await shownAttempts(ctx, null)).list], args.query);
    if (args.sortKey === "ID") rows.sort((a, b) => a.id.localeCompare(b.id));
    return paginate("SubscriptionBillingAttempt", rows, (a) => a.id, args, (a) => attemptNode(ctx, a));
  },
  subscriptionBillingAttempt: async (_p, { id }: { id: string }, ctx) => {
    const parsed = parseTypedGid(id, "SubscriptionBillingAttempt");
    if (parsed?.kind !== "uuid") return null;
    const a = await findReadableShownAttempt(ctx, parsed.id);
    return a ? attemptNode(ctx, a) : null;
  },
};
