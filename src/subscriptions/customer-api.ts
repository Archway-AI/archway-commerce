// Subscription contracts in the Customer Account API: `Customer.subscriptionContracts`, `Customer.subscriptionContract(id)`, and the mutations a customer
// uses on their own subscription (cancel, pause, activate, change delivery, skip or restore a billing cycle). The customer comes from the access token and from nothing in the query.
// A mutation is a governed action (cm.subscription.*): it is asked of governance as an agent acting for the customer, run once, and the contract is read again.
import { contractAttributes, contractAttributesOf } from "./custom-attributes.ts";
import { WriteError } from "../admin/input.ts";
import type { AddressInput } from "../customer/addresses.ts";
import { withTx } from "../db/client.ts";
import { deliveryOptions, deliverySelection, shippingAddress, STALE_QUOTE } from "./customer-delivery.ts";
import { connection, loadOrderById, orderConnection, orderNode, once } from "../customer/account.ts";
import type { AccountCtx, PageArgs } from "../customer/account.ts";
import { GovernanceError } from "../governance/port.ts";
import type { ActionName } from "../governance/actions.ts";
import { governed } from "../governance/run.ts";
import { gid, iso, money, parseGid } from "../format.ts";
import { logger } from "../ops/log.ts";
import { addInterval, contractShipping, readContracts } from "./contracts.ts";
import type { ContractRow } from "./contracts.ts";

const count = (n: number) => ({ count: n, precision: "EXACT" });
const policy = (interval: string, intervalCount: number) => ({ interval, intervalCount: count(intervalCount), anchors: [] as unknown[] });

/** The plain id of a contract in a gid a storefront may have percent-encoded. */
function contractLegacyId(id: string): bigint | null {
  let plain = id;
  if (!plain.startsWith("gid://")) { try { plain = decodeURIComponent(plain); } catch { /* keep as given */ } }
  const parsed = parseGid(plain);
  return parsed?.type === "SubscriptionContract" && /^\d{1,18}$/.test(parsed.id) ? BigInt(parsed.id) : null;
}

async function ownedContract(ctx: AccountCtx, id: string) {
  const legacyId = contractLegacyId(id);
  const { orgId, customerId } = ctx.principal;
  return legacyId == null ? undefined : (await readContracts(ctx.db, orgId, { customerId, legacyId }))[0];
}

export const loadContracts = (ctx: AccountCtx) =>
  once(ctx, "subscription-contracts", () => readContracts(ctx.db, ctx.principal.orgId, { customerId: ctx.principal.customerId }));

// ---- nodes --------------------------------------------------------------------------------------

export type Cycle = { index: number; at: Date; skipped: boolean };

/**
 * The cycles from the next billing date on: skipped ones that are still ahead, then `ahead` unbilled ones. The Customer Account API and the Admin
 * API (src/admin-graphql/subscription-billing.ts) both list these, so they agree.
 */
export function cyclesOf(c: ContractRow, ahead = 6) {
  const out: Cycle[] = [];
  const now = Date.now();
  const skipped = c.skippedDates.filter((d) => d.getTime() > now).sort((a, b) => a.getTime() - b.getTime());
  let index = c.cyclesBilled;
  for (const at of skipped) out.push({ index: index++, at, skipped: true });
  if (c.status === "active" && c.nextBillingAt) {
    let at = c.nextBillingAt;
    for (let i = 0; i < ahead; i++, at = addInterval(at, c.billingInterval, c.billingIntervalCount)) out.push({ index: index++, at, skipped: false });
  }
  return out;
}

export const cycleNode = (c: ContractRow, x: Cycle) => ({
  __typename: "SubscriptionBillingCycle", cycleIndex: x.index, cycleStartAt: iso(x.at), cycleEndAt: iso(addInterval(x.at, c.billingInterval, c.billingIntervalCount)),
  billingAttemptExpectedDate: iso(x.at), edited: false, skipped: x.skipped, status: "UNBILLED",
});

/** The fields of a contract that need nothing but its row: what the Customer Account API and the Admin API both show. */
export function contractView(c: ContractRow) {
  const cur = c.currency;
  const lines = c.lines.map((l, i) => ({
    __typename: "SubscriptionLine", id: gid("SubscriptionLine", l.lineId ?? `${c.legacyId}${i}`), title: l.productTitle, name: l.variantTitle && l.variantTitle !== "Default Title" ? `${l.productTitle} - ${l.variantTitle}` : l.productTitle,
    variantTitle: l.variantTitle === "Default Title" ? null : l.variantTitle, sku: l.sku, quantity: l.quantity, requiresShipping: l.requiresShipping, taxable: true,
    currentPrice: money(BigInt(l.unitMinor), cur), lineDiscountedPrice: money(BigInt(l.unitMinor) * BigInt(l.quantity), cur),
    image: null, variantImage: null, onlineStoreUrl: null, customAttributes: l.attributes, discountAllocations: [],
    sellingPlanName: l.sellingPlanName,
  }));
  return {
    __typename: "SubscriptionContract", id: gid("SubscriptionContract", c.legacyId), status: c.status.toUpperCase(), createdAt: iso(c.createdAt), updatedAt: iso(c.updatedAt),
    // A contract made before db/0789 holds none of its own: each API's node reads its origin order's instead (contractAttributes).
    currencyCode: cur, note: c.note, customAttributes: contractAttributesOf(c.customAttributes ?? []), nextBillingDate: c.nextBillingAt ? iso(c.nextBillingAt) : null, revisionId: String(c.version),
    billingPolicy: { ...policy(c.billingInterval, c.billingIntervalCount), minCycles: null, maxCycles: null },
    deliveryPolicy: policy(c.deliveryInterval, c.deliveryIntervalCount),
    deliveryPrice: money(c.deliveryPriceMinor, cur),
    lastPaymentStatus: c.lastPaymentStatus ? c.lastPaymentStatus.toUpperCase() : null,
    lastBillingAttemptErrorType: c.lastBillingError ? "PAYMENT_ERROR" : null,
    lineCount: lines.length, linesCount: count(lines.length), lineNodes: lines,
  };
}

export function contractNode(ctx: AccountCtx, c: ContractRow) {
  const { lineNodes: lines, ...view } = contractView(c);
  return {
    ...view,
    // Its own attributes, or, on a contract made before db/0789, its origin order's: what the Admin API shows and each renewal order carries.
    customAttributes: () => contractAttributes(ctx.db, c),
    appEligibleForCustomerActions: true, app: null, paymentInstrument: null, priceBreakdownEstimate: null,
    deliveryMethod: async () => {
      const origin = c.originOrderId ? await loadOrderById(ctx, c.originOrderId) : null;
      const { address, title } = contractShipping(c, origin);
      return address ? {
        __typename: "SubscriptionDeliveryMethodShipping", address,
        shippingOption: { title, presentmentTitle: title, description: null },
      } : null;
    },
    lines: (args: PageArgs) => connection(lines, args, (n) => n.id),
    discounts: (args: PageArgs) => connection([], args, () => ""),
    orders: (args: PageArgs) => orderConnection(ctx, args, c.id),
    originOrder: async () => { const o = c.originOrderId ? await loadOrderById(ctx, c.originOrderId) : null; return o ? orderNode(ctx, o) : null; },
    upcomingBillingCycles: (args: PageArgs) => connection(cyclesOf(c).map((x) => cycleNode(c, x)), args, (n) => n.cycleIndex.toString()),
  };
}

const SORTERS: Record<string, (a: ContractRow, b: ContractRow) => number> = {
  CREATED_AT: (a, b) => a.createdAt.getTime() - b.createdAt.getTime(), UPDATED_AT: (a, b) => a.updatedAt.getTime() - b.updatedAt.getTime(),
  ID: (a, b) => Number(a.legacyId - b.legacyId), STATUS: (a, b) => a.status.localeCompare(b.status),
};

/** Shopify's search syntax for contracts, the part storefronts use: `status:active`, and a bare word that must be a status. Every term must hold. */
const matches = (c: ContractRow, query: string | null | undefined) => (query ?? "").split(/\s+/).filter(Boolean).every((term) => {
  const m = /^status:(\w+)$/i.exec(term);
  return m ? c.status === m[1].toLowerCase() : true;
});

/** The `Customer` fields subscriptions add. */
export const customerSubscriptionFields = (ctx: AccountCtx) => ({
  subscriptionContracts: async (args: PageArgs & { sortKey?: string | null; query?: string | null }) => {
    const rows = (await loadContracts(ctx)).filter((c) => matches(c, args.query));
    rows.sort((a, b) => (SORTERS[args.sortKey ?? "ID"] ?? SORTERS.ID)(a, b) || Number(a.legacyId - b.legacyId));
    return connection(rows.map((c) => contractNode(ctx, c)), args, (n) => n.id);
  },
  subscriptionContract: async ({ id }: { id: string }) => {
    const legacy = contractLegacyId(id);
    const row = legacy === null ? undefined : (await loadContracts(ctx)).find((c) => c.legacyId === legacy);
    return row ? contractNode(ctx, row) : null;
  },
});

/**
 * The cycle a skip may name (in both APIs): the next one that is not skipped, chosen by its index or by a date inside it. Every other cycle is
 * refused with the reason.
 */
export function selectNextCycle(c: ContractRow, selector: { index?: number | null; date?: string | null }): { next: Cycle } | { error: string } {
  const next = cyclesOf(c).find((x) => !x.skipped);
  if (!next) return { error: "This subscription has no billing cycle to skip" };
  const { index, date } = selector;
  const end = addInterval(next.at, c.billingInterval, c.billingIntervalCount).getTime();
  const hit = index != null ? index === next.index : date != null ? new Date(date).getTime() >= next.at.getTime() && new Date(date).getTime() < end : false;
  return hit ? { next } : { error: "Only the next billing cycle can be skipped" };
}

// ---- mutations ----------------------------------------------------------------------------------

type UserError = { code: string; field: string[]; message: string };
const NOT_FOUND: UserError = { code: "SUBSCRIPTION_CONTRACT_DOES_NOT_EXIST", field: ["subscriptionContractId"], message: "Subscription contract does not exist" };

type Selected = { contract: ContractRow } & ({ billingDate: Date } | { delivery: NonNullable<ReturnType<typeof deliverySelection>> });

/** Runs one governed action for the signed-in customer on one of their contracts. Returns the contract as it is after, or what went wrong. */
async function act(ctx: AccountCtx, action: ActionName, contractId: string, selected?: Selected): Promise<{ contract: ContractRow } | { error: UserError }> {
  const { orgId, customerId } = ctx.principal;
  const seen = selected?.contract ?? await ownedContract(ctx, contractId);
  if (!seen) return { error: NOT_FOUND };
  const rt = ctx.deps.runtime;
  if (!rt) return { error: { code: "INVALID", field: [], message: "Subscriptions cannot be changed on this server" } };
  const who = `customer:${customerId}`;
  const at = selected && "billingDate" in selected ? selected.billingDate.toISOString() : undefined;
  const delivery = selected && "delivery" in selected ? selected.delivery : undefined;
  const billing = action === "cm.subscription.unskip" ? { skippedAt: at } : at ? { expectedCycleAt: at } : {};
  try {
    const result = await governed(rt, {
      action, params: { contractId: seen.id, customerId, by: who, ...billing, ...delivery },
      actor: { kind: "agent", id: who, display: `Customer ${customerId}`, role: "agent", orgId, onBehalfOf: who },
      // One request per contract state: a double click replays the answer, a change after it is a new request.
      idempotencyKey: delivery ? `${action}:${seen.id}:${delivery.quoteDigest}:${delivery.expiresAt}`
        : `${action}:${seen.id}:v${seen.version}${action === "cm.subscription.unskip" ? `:${at}` : ""}`,
    });
    if (result.kind !== "executed") {
      let message = "This change is being processed";
      if (result.kind === "pending") message = "This change is waiting for approval";
      if (result.kind === "ended") message = delivery ? STALE_QUOTE : "This change did not complete";
      return { error: { code: "INVALID", field: [], message } };
    }
  } catch (error) {
    if (error instanceof WriteError) {
      const ended = error.status === 409 && /cancelled|expired|failed/.test(error.message);
      return { error: { code: error.status === 404 ? NOT_FOUND.code : ended ? "CONTRACT_TERMINATED" : "INVALID", field: ["subscriptionContractId"], message: error.message } };
    }
    // Governance said no, or Stripe could not be reached: the contract is as it was, and the customer is told to try again.
    logger.error("subscription.change_failed", error, { orgId, action, contractId: seen.id });
    return { error: { code: "INVALID", field: [], message: error instanceof GovernanceError ? "This change cannot be made right now" : "The change could not be made. Please try again in a moment." } };
  } finally {
    ctx.memo.delete("subscription-contracts");
  }
  const [after] = await readContracts(ctx.db, orgId, { customerId, id: seen.id });
  return after ? { contract: after } : { error: NOT_FOUND };
}

const statusUpdate = (action: ActionName) => async (_p: unknown, { subscriptionContractId }: { subscriptionContractId: string }, ctx: AccountCtx) => {
  const done = await act(ctx, action, subscriptionContractId);
  return "error" in done ? { contract: null, userErrors: [done.error] } : { contract: contractNode(ctx, done.contract), userErrors: [] };
};

type CycleInput = { contractId: string; selector: { index?: number | null; date?: string | null } };

export function selectSkippedCycle(c: ContractRow, { index, date }: CycleInput["selector"]): { next: Cycle } | { error: string } {
  if ((index == null) === (date == null)) return { error: "Choose a billing cycle by index or date" };
  const at = date == null ? NaN : new Date(date).getTime();
  const skipped = cyclesOf(c, 0);
  const next = skipped.find((x) => index != null ? x.index === index
    : x.at.getTime() <= at && at < addInterval(x.at, c.billingInterval, c.billingIntervalCount).getTime());
  if (!next) return { error: "No upcoming skipped billing cycle matches this selector" };
  if (next !== skipped.at(-1)) return { error: "A later billing cycle is skipped: unskip it first" };
  return { next };
}

const changeCycle = (action: "cm.subscription.skip" | "cm.subscription.unskip") =>
  async (_p: unknown, { billingCycleInput }: { billingCycleInput: CycleInput }, ctx: AccountCtx) => {
    const invalid = (message: string, field = "selector") => ({
      billingCycle: null, userErrors: [{ code: "INVALID", field: ["billingCycleInput", field], message }],
    });
    const { contractId, selector } = billingCycleInput;
    const legacy = contractLegacyId(contractId);
    const seen = legacy === null ? undefined : (await loadContracts(ctx)).find((c) => c.legacyId === legacy);
    if (!seen) return invalid(NOT_FOUND.message, "contractId");
    const skip = action === "cm.subscription.skip";
    const chosen = skip ? selectNextCycle(seen, selector) : selectSkippedCycle(seen, selector);
    if ("error" in chosen) return invalid(chosen.error);
    const { next } = chosen;
    const done = await act(ctx, action, contractId, { contract: seen, billingDate: next.at });
    if ("error" in done) return invalid(done.error.message, done.error.code === NOT_FOUND.code ? "contractId" : "selector");
    return { billingCycle: cycleNode(done.contract, { ...next, skipped: skip }), userErrors: [] };
  };

type DeliveryInput = {
  subscriptionContractId: string;
  subscriptionDeliveryOptionsResultToken: string;
  deliveryMethodInput: { shipping?: { shippingAddress?: AddressInput | null } | null; localDelivery?: unknown; pickup?: unknown };
};

async function fetchDelivery(_p: unknown, input: { subscriptionContractId: string; address?: AddressInput | null }, ctx: AccountCtx) {
  const c = await ownedContract(ctx, input.subscriptionContractId);
  if (!c) return { deliveryOptionsResult: null, userErrors: [NOT_FOUND] };
  const parsed = shippingAddress(input.address);
  if ("error" in parsed) return { deliveryOptionsResult: null, userErrors: [{ code: "INVALID", field: ["address"], message: parsed.error }] };
  try {
    const deliveryOptionsResult = await withTx(ctx.db, tx => deliveryOptions(tx, c, parsed.address, ctx.secret, ctx.deps.now()),
      { orgId: c.orgId, accessMode: "read only", isolationLevel: "repeatable read" });
    return { deliveryOptionsResult, userErrors: [] };
  } catch (error) {
    if (!(error instanceof WriteError)) throw error;
    return { deliveryOptionsResult: { __typename: "SubscriptionDeliveryOptionsResultFailure", message: error.message }, userErrors: [] };
  }
}

async function selectMethod(_p: unknown, input: DeliveryInput, ctx: AccountCtx) {
  const c = await ownedContract(ctx, input.subscriptionContractId);
  if (!c) return { contract: null, userErrors: [NOT_FOUND] };
  const invalid = (field: string, message: string) => ({ contract: null, userErrors: [{ code: "INVALID", field: [field], message }] });
  const { shipping, pickup, localDelivery } = input.deliveryMethodInput;
  if (!shipping || pickup || localDelivery) return invalid("deliveryMethodInput", "Select a shipping method only");
  const parsed = shippingAddress(shipping.shippingAddress);
  if ("error" in parsed) return invalid("deliveryMethodInput", parsed.error);
  const delivery = deliverySelection(c, parsed.address, input.subscriptionDeliveryOptionsResultToken, ctx.secret, ctx.deps.now());
  if (!delivery) return invalid("subscriptionDeliveryOptionsResultToken", STALE_QUOTE);
  const done = await act(ctx, "cm.subscription.select_delivery", input.subscriptionContractId, { contract: c, delivery });
  if ("error" in done) return invalid("subscriptionDeliveryOptionsResultToken", done.error.message);
  return { contract: contractNode(ctx, done.contract), userErrors: [] };
}

export const subscriptionMutations = {
  subscriptionContractFetchDeliveryOptions: fetchDelivery,
  subscriptionContractSelectDeliveryMethod: selectMethod,
  subscriptionContractCancel: statusUpdate("cm.subscription.cancel"),
  subscriptionContractPause: statusUpdate("cm.subscription.pause"),
  subscriptionContractActivate: statusUpdate("cm.subscription.resume"),
  subscriptionBillingCycleSkip: changeCycle("cm.subscription.skip"),
  subscriptionBillingCycleUnskip: changeCycle("cm.subscription.unskip"),
};
