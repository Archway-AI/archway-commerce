// A subscription contract's draft (Shopify's SubscriptionDraft, CORE-SUB-1 phase 2). Opening a draft copies the contract's note, delivery price and
// lines into a row of its own; every edit changes that row alone. Only the commit changes the contract: in one transaction that holds the contract's
// row from the check to the write, Stripe's items (keyed by the governance request id), then the contract row, its outbox event and the draft's status.
//
// A draft of a contract not made yet (subscriptionContractCreate, CORE-SUB-2) has no contract: its proposal says what the contract will be (customer,
// currency, next billing date, policies, saved card, delivery method). Its commit makes a Stripe subscription on that card, on trial until the next
// billing date so nothing is charged now, then the contract (createContract).
//
// Prices are never worked out here. A line keeps the unit price it was given (a staff-typed Decimal, parsed by the Admin API's money parser) or the one
// the contract stored; the commit sends Stripe those same amounts, built the way the checkout builds a subscription's items.
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { and, eq, isNotNull, lte, ne, sql } from "drizzle-orm";
import type Stripe from "stripe";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { WriteError } from "../admin/input.ts";
import { tagMetadata } from "../checkout/environment.ts";
import type { EnvironmentTag } from "../checkout/environment.ts";
import { STRIPE_CLIENT_CALL } from "../checkout/stripe.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { lineProductData, SHIPPING_TAX_CODE } from "../checkout/start.ts";
import { addressFormat, sameProvince } from "../checkout/address-format.ts";
import { lockCustomersOf, lockHolders } from "../customer/holders.ts";
import { withTx } from "../db/client.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import * as cm from "../db/schema.ts";
import { canonicalJson, paramsDigest } from "../governance/canonical.ts";
import { contractAttributesOf, recurringLineAttributesOf } from "./custom-attributes.ts";
import type { Attribute, ContractLine, ContractProposal, SubscriptionDraftLine as DraftLine } from "../db/schema.ts";
import { minorAsNumber } from "../money/money.ts";
import { supportsCheckoutCurrency } from "../money/currencies.ts";
import { ratedCurrencies, readMarkets } from "../markets/store.ts";
import { recurringParams, STRIPE_MAX_RECURRING_ITEMS } from "./checkout.ts";
import { applyDiscountCode, couponOf, planDraftDiscounts, removeDraftDiscount, renewalDiscount } from "./discounts.ts";
import type { StripeCoupon } from "./discounts.ts";
import { requireMitMethod } from "./mit-consent.ts";
import { checkMitEdit, requireStripeBilling, DEAD_AFTER_MS, NEXT_BILLING_MAX_MS, nextBillingProblem, planStagedChange, queueContractEvent, queueContractTransition, STRIPE_CANCEL_CALL, stripeRefused, stripeBillingId } from "./contracts.ts";
import { assertStripeRoute, stripeConnection } from "../payments/events.ts";
import { paymentsFor } from "../shop/payments.ts";
import { effectiveStripeTaxCode, nonTaxableVariantIds, productTaxCodes } from "../tax/product-tax-code.ts";
import { currentShopSettings, parseNonRecurringLineAttributeKeys } from "../shop/settings.ts";
import type { ContractRow } from "./contracts.ts";
import { destinationProblems } from "./destination.ts";
import { ownsSubscriptionTarget, requireDraftOwner, requireOwner } from "./ownership.ts";

export type DraftRow = typeof cm.subscriptionDrafts.$inferSelect;

/** A line's fields a draft edit may set. The ids are the variant's and the selling plan's uuids; `unitMinor` is minor units as a decimal string. */
export type LineInput = { variantId?: string; quantity?: number; unitMinor?: string; sellingPlanId?: string; sellingPlanName?: string; attributes?: Attribute[] };
export type DraftEdit =
  | { op: "update"; deliveryMethod?: cm.ContractDeliveryMethod; note?: string | null; deliveryPriceMinor?: string; customAttributes?: Attribute[]; contractStatus?: "active" | "paused" | "cancelled"; nextBillingAt?: string }
  | { op: "line_add"; line: LineInput & { variantId: string; quantity: number; unitMinor: string } }
  | { op: "line_update"; lineId: string; line: LineInput }
  | { op: "line_remove"; lineId: string }
  | { op: "discount_apply"; code: string }
  | { op: "discount_remove"; discountId: string };

/** A refusal in Shopify's SubscriptionDraftUserError shape: the field path, the message and a SubscriptionDraftErrorCode. */
const refuse = (field: string[] | null, message: string, code: string): never => {
  throw new WriteError(422, message, [{ field, message, code }]);
};

/** The id each of a contract's lines shows as its SubscriptionLine: the one a draft gave it, or the contract's legacy id and the line's index. */
export const contractLineIds = (c: ContractRow): string[] => c.lines.map((l, i) => l.lineId ?? `${c.legacyId}${i}`);

function contractDraftLines(c: ContractRow): DraftLine[] {
  const ids = contractLineIds(c);
  return c.lines.map((l, i) => ({ ...l, lineId: ids[i] }));
}

const normalizedLines = (lines: readonly DraftLine[]) => lines.map((l) => ({ ...l, attributes: l.attributes ?? [] }));

async function contractBaseDigest(tx: Tx, orgId: string, c: ContractRow): Promise<string> {
  const t = cm.subscriptionDiscounts;
  // Restoring the same discount can replace its Stripe coupon. Only the contract's discount content belongs in the snapshot.
  const discounts = await tx.select({
    id: t.id, discountCodeId: t.discountCodeId, code: t.code, terms: t.terms, recurringCycleLimit: t.recurringCycleLimit,
    amountMinor: t.amountMinor, allocations: t.allocations, usageCount: t.usageCount, spentAt: t.spentAt,
  }).from(t).where(and(eq(t.orgId, orgId), eq(t.contractId, c.id), eq(t.status, "active"))).orderBy(t.id);
  return paramsDigest({
    deliveryMethod: c.deliveryMethod ?? null,
    lines: normalizedLines(contractDraftLines(c)), deliveryPriceMinor: c.deliveryPriceMinor.toString(), note: c.note,
    customAttributes: c.customAttributes && contractAttributesOf(c.customAttributes),
    discounts: discounts.map((d) => ({ ...d, amountMinor: d.amountMinor.toString(), spentAt: d.spentAt?.toISOString() ?? null })),
  });
}

const NEXT_BILLING_ACTIVE = "A next billing date can be set only on a contract that is active";

const editable = (c: ContractRow) => c.status === "active" || c.status === "paused";

/**
 * Holds the customer a draft is for (its contract's, or the one a new contract's draft proposes) before the contract or the draft is read: the lock order of
 * src/customer/holders.ts. An erasure of them holds their row from its start to its commit, so a draft is opened, edited or committed wholly before it (the
 * erasure then wipes what the draft holds) or wholly after it (the draft reads what the erasure left).
 */
async function lockDraftCustomer(tx: Tx, orgId: string, of: { contractId: string } | { draftId: string }): Promise<void> {
  const t = cm.subscriptionContracts;
  const d = cm.subscriptionDrafts;
  await lockCustomersOf(tx, orgId, async () => {
    if ("contractId" in of) return (await tx.select({ id: t.customerId }).from(t).where(and(eq(t.orgId, orgId), eq(t.id, of.contractId)))).map((r) => r.id);
    const [row] = await tx.select({ contract: t.customerId, proposal: d.proposal }).from(d).leftJoin(t, and(eq(t.orgId, d.orgId), eq(t.id, d.contractId)))
      .where(and(eq(d.orgId, orgId), eq(d.id, of.draftId)));
    const id = row?.contract ?? row?.proposal?.customerId;
    return id ? [id] : [];
  });
}

/** Opens a draft of the contract: a copy of what a draft may change, at the contract's current version. `app`: the requesting app, which must own the contract and owns the draft. */
export async function openDraft(tx: Tx, orgId: string, contractId: string, now: Date, app?: string): Promise<DraftRow> {
  const t = cm.subscriptionContracts;
  await lockDraftCustomer(tx, orgId, { contractId });
  const [c] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, contractId))).for("share");
  if (!c) return refuse(["contractId"], "Subscription contract does not exist", "INVALID");
  requireOwner(app, c);
  if (!editable(c)) return refuse(["contractId"], `This subscription is ${c.status}: only an active or paused contract can be changed`, "INVALID");
  const [draft] = await tx.insert(cm.subscriptionDrafts).values({
    orgId, id: randomUUID(), contractId: c.id, baseVersion: c.version, status: "open", note: c.note, deliveryPriceMinor: c.deliveryPriceMinor,
    baseDigest: await contractBaseDigest(tx, orgId, c),
    ...(c.billingEngine === "archway_mit" ? {
      billingEngine: c.billingEngine, expectedBillingRevision: c.billingRevision,
      paymentProvider: c.paymentProvider, providerAccountId: c.providerAccountId, merchantAccountId: c.merchantAccountId,
    } : {}),
    customAttributes: c.customAttributes && contractAttributesOf(c.customAttributes), // as the contract shows them: without an order-only key
    lines: contractDraftLines(c), removedLines: [], createdAt: now, updatedAt: now, appId: app ?? null,
  }).returning();
  return draft;
}

/** Holds the contract a draft is of (none for a new contract's draft), sharing it with other readers. */
async function lockDraftContract(tx: Tx, orgId: string, draftId: string): Promise<void> {
  const d = cm.subscriptionDrafts;
  const t = cm.subscriptionContracts;
  const [row] = await tx.select({ contractId: d.contractId }).from(d).where(and(eq(d.orgId, orgId), eq(d.id, draftId)));
  if (row?.contractId) await tx.select({ id: t.id }).from(t).where(and(eq(t.orgId, orgId), eq(t.id, row.contractId))).for("share");
}

async function lockOpenDraft(tx: Tx, orgId: string, draftId: string): Promise<DraftRow> {
  const d = cm.subscriptionDrafts;
  const [draft] = await tx.select().from(d).where(and(eq(d.orgId, orgId), eq(d.id, draftId))).for("update");
  if (!draft) return refuse(["draftId"], "Subscription draft does not exist", "INVALID");
  if (draft.status === "committed") return refuse(["draftId"], "This draft is already committed", "COMMITTED");
  return draft;
}

/** The catalogue fields of a line for a variant: its product's title, its own title, sku and shipping. */
async function variantFields(tx: Tx, orgId: string, variantId: string, field: string[]) {
  const v = cm.variants;
  const p = cm.products;
  const [row] = await tx.select({ variantId: v.id, productId: v.productId, variantTitle: v.title, sku: v.sku, requiresShipping: v.requiresShipping, productTitle: p.title })
    .from(v).innerJoin(p, and(eq(p.orgId, v.orgId), eq(p.id, v.productId))).where(and(eq(v.orgId, orgId), eq(v.id, variantId)));
  return row ?? refuse(field, "Product variant does not exist", "INVALID");
}

/** A selling plan a line may be on: one that bills on the contract's schedule (one Stripe subscription bills all its items together). */
async function planFields(tx: Tx, orgId: string, contract: ContractRow, planId: string, field: string[]) {
  const s = cm.sellingPlans;
  const [plan] = await tx.select().from(s).where(and(eq(s.orgId, orgId), eq(s.id, planId)));
  if (!plan) return refuse(field, "Selling plan does not exist", "INVALID");
  if (plan.billingInterval !== contract.billingInterval || plan.billingIntervalCount !== contract.billingIntervalCount) {
    return refuse(field, "This selling plan bills on another schedule than the subscription contract", "INVALID");
  }
  return { sellingPlanId: plan.id, sellingPlanName: plan.name, sellingPlanLegacyId: String(plan.legacyId) };
}

/** A line with the edit's fields applied. A new variant brings its own catalogue fields; a new plan its name unless the edit names one. */
async function applyLine(tx: Tx, orgId: string, contract: ContractRow, base: DraftLine, input: LineInput): Promise<DraftLine> {
  const line = { ...base };
  if (input.variantId !== undefined) Object.assign(line, await variantFields(tx, orgId, input.variantId, ["input", "productVariantId"]));
  if (input.sellingPlanId !== undefined) Object.assign(line, await planFields(tx, orgId, contract, input.sellingPlanId, ["input", "sellingPlanId"]));
  if (input.sellingPlanName !== undefined) line.sellingPlanName = input.sellingPlanName;
  if (input.quantity !== undefined) line.quantity = input.quantity;
  if (input.unitMinor !== undefined) line.unitMinor = input.unitMinor;
  if (input.attributes !== undefined) {
    const extraExcluded = input.attributes.length
      ? parseNonRecurringLineAttributeKeys((await currentShopSettings(tx, orgId)).subscriptions.nonRecurringLineAttributeKeys)
      : [];
    line.attributes = recurringLineAttributesOf(input.attributes, extraExcluded);
  }
  return line;
}

/** The line a draft edit names: one of its lines, or a refusal that tells a line the draft removed from one it never had. */
function lineOf(draft: DraftRow, lineId: string): number {
  const at = draft.lines.findIndex((l) => l.lineId === lineId);
  if (at >= 0) return at;
  if (draft.removedLines.some((l) => l.lineId === lineId)) return refuse(["lineId"], "This line was already removed from the draft", "ALREADY_REMOVED");
  return refuse(["lineId"], "Subscription line does not exist on this draft", "INVALID");
}

/** How many items Stripe would bill for these lines and delivery price: one per line, and one for a delivery price above zero (itemsOf). */
const itemCount = (lines: number, deliveryPriceMinor: bigint) => lines + (deliveryPriceMinor > 0n ? 1 : 0);
const TOO_MANY = `Stripe bills at most ${STRIPE_MAX_RECURRING_ITEMS} items on a subscription, the delivery price included`;

/**
 * Applies one edit to an open draft. Only the draft row changes, and a discount code the draft applies or removes (discounts.ts). Returns the draft and
 * the line or the discount the edit touched.
 */
export async function editDraft(tx: Tx, orgId: string, draftId: string, edit: DraftEdit, now: Date, app?: string): Promise<{ draft: DraftRow; lineId: string | null; discountId?: string }> {
  await lockDraftCustomer(tx, orgId, { draftId });
  // An app's edit holds its contract against a reassignment (contracts.ts assignContractApp) until it commits, taken before the draft as a commit takes them.
  if (app !== undefined) await lockDraftContract(tx, orgId, draftId);
  const draft = await lockOpenDraft(tx, orgId, draftId);
  const [contract] = draft.proposal ? [proposedContract(draft, draft.proposal)] : await tx.select().from(cm.subscriptionContracts)
    .where(and(eq(cm.subscriptionContracts.orgId, orgId), eq(cm.subscriptionContracts.id, draft.contractId!)));
  requireDraftOwner(app, draft, contract);
  const patch: Partial<typeof cm.subscriptionDrafts.$inferInsert> = { updatedAt: now };
  let lineId: string | null = null;
  let discountId: string | undefined;
  switch (edit.op) {
    case "update":
      if (edit.deliveryMethod !== undefined) {
        const title = edit.deliveryMethod.title ?? draft.deliveryMethod?.title ?? await shippingTitle(tx, contract);
        const deliveryMethod = { address: edit.deliveryMethod.address, title };
        if (draft.proposal) patch.proposal = { ...draft.proposal, deliveryMethod };
        else patch.deliveryMethod = deliveryMethod;
      }
      if (edit.note !== undefined) patch.note = edit.note;
      if (edit.customAttributes !== undefined) patch.customAttributes = edit.customAttributes;
      if (edit.contractStatus !== undefined || edit.nextBillingAt !== undefined) {
        // Judged as the commit will judge it, on the contract as it is now (the commit judges it again: the contract may change before then).
        if (draft.proposal) {
          if (edit.contractStatus !== undefined && edit.contractStatus !== "active") return refuse(["input", "status"], "A new subscription contract starts active", "INVALID");
          if (edit.nextBillingAt !== undefined) return refuse(["input", "nextBillingDate"], "A new subscription contract's next billing date is the one it is made with", "INVALID");
        }
        const target = edit.contractStatus ?? draft.contractStatus ?? contract.status;
        if (edit.contractStatus !== undefined) {
          if (!["active", "paused", "cancelled"].includes(edit.contractStatus)) return refuse(["input", "status"], "A draft can set a contract's status to ACTIVE, PAUSED or CANCELLED", "INVALID");
          // A status the contract has already is no change: a draft that sets one and then the other leaves the contract's.
          patch.contractStatus = edit.contractStatus === contract.status ? null : edit.contractStatus;
          patch.statusChangeSentAttempt = null;
          if (target !== "active" && draft.nextBillingAt && edit.nextBillingAt === undefined) return refuse(["input", "status"], NEXT_BILLING_ACTIVE, "INVALID");
        }
        if (edit.nextBillingAt !== undefined) {
          if (target !== "active") return refuse(["input", "nextBillingDate"], NEXT_BILLING_ACTIVE, "INVALID");
          const date = new Date(Math.floor(new Date(edit.nextBillingAt).getTime() / 1000) * 1000);
          const problem = nextBillingProblem({ ...contract, status: "active" }, date, now);
          if (problem) return refuse(["input", "nextBillingDate"], problem.message, "INVALID");
          patch.nextBillingAt = date;
          patch.statusChangeSentAttempt = null;
        }
      }
      if (edit.deliveryPriceMinor !== undefined) {
        patch.deliveryPriceMinor = BigInt(edit.deliveryPriceMinor);
        if (contract.billingEngine === "stripe_billing" && itemCount(draft.lines.length, patch.deliveryPriceMinor) > STRIPE_MAX_RECURRING_ITEMS) return refuse(["input", "deliveryPrice"], TOO_MANY, "TOO_MANY_LINES");
      }
      break;
    case "line_add": {
      if (contract.billingEngine === "stripe_billing" && itemCount(draft.lines.length + 1, draft.deliveryPriceMinor) > STRIPE_MAX_RECURRING_ITEMS) return refuse(["input"], TOO_MANY, "TOO_MANY_LINES");
      // A line on no named plan goes on the plan of the contract's first line: the contract has one schedule.
      const first = draft.lines[0] ?? draft.removedLines[0];
      const line = await applyLine(tx, orgId, contract, { ...first, lineId: randomUUID(), attributes: [] }, edit.line);
      // A new contract's first line has no line to take its plan from.
      if (!line.sellingPlanId) return refuse(["input", "sellingPlanId"], "The first line of a new subscription contract names its selling plan", "PRESENCE");
      lineId = line.lineId;
      patch.lines = [...draft.lines, line];
      break;
    }
    case "line_update": {
      const at = lineOf(draft, edit.lineId);
      lineId = edit.lineId;
      const lines = [...draft.lines];
      lines[at] = await applyLine(tx, orgId, contract, draft.lines[at], edit.line);
      patch.lines = lines;
      break;
    }
    case "line_remove": {
      const at = lineOf(draft, edit.lineId);
      lineId = edit.lineId;
      patch.lines = draft.lines.filter((_, i) => i !== at);
      patch.removedLines = [...draft.removedLines, draft.lines[at]];
      break;
    }
    case "discount_apply":
      if (draft.proposal && draft.billingEngine === "archway_mit") {
        if (draft.proposal.pendingDiscount) return refuse(["redeemCode"], "A subscription contract takes one discount", "TOO_MANY_DISCOUNTS");
        discountId = randomUUID();
        patch.proposal = { ...draft.proposal, pendingDiscount: { id: discountId, code: edit.code } };
        break;
      }
      discountId = (await applyDiscountCode(tx, orgId, draft, contract, edit.code, now)).id;
      break;
    case "discount_remove":
      discountId = edit.discountId;
      if (draft.billingEngine === "archway_mit" && draft.proposal?.pendingDiscount?.id === discountId) {
        patch.proposal = { ...draft.proposal, pendingDiscount: undefined };
        break;
      }
      if ((await removeDraftDiscount(tx, orgId, draft, edit.discountId)).fromContract) patch.removedDiscountIds = [...draft.removedDiscountIds, edit.discountId];
      break;
  }
  const d = cm.subscriptionDrafts;
  const [row] = await tx.update(d).set(patch).where(and(eq(d.orgId, orgId), eq(d.id, draft.id))).returning();
  return { draft: row, lineId, discountId };
}

// ---- commit --------------------------------------------------------------------------------------

/** What Stripe bills each cycle for a contract's lines and delivery price: one item per line, and the delivery price as an item of its own. */
/** Under Stripe Tax (`exclusiveTax`) a line's product carries its effective tax code (nontaxable `txcd_00000000` when variant.taxable is false, else product tax code), as at checkout (start.ts sessionParams). */
type Item = { product: Stripe.ProductCreateParams; quantity: number; unitMinor: bigint };
function itemsOf(lines: readonly ContractLine[], deliveryPriceMinor: bigint, shippingName: string, exclusiveTax: boolean, taxCodes: ReadonlyMap<string, string>, nonTaxable: ReadonlySet<string> = NO_NON_TAXABLE): Item[] {
  return [
    ...lines.map((l) => {
      const taxCode = exclusiveTax ? effectiveStripeTaxCode({ taxable: !nonTaxable.has(l.variantId), taxCode: taxCodes.get(l.productId) }) : undefined;
      return { product: { ...lineProductData(l), ...(taxCode ? { tax_code: taxCode } : {}) }, quantity: l.quantity, unitMinor: BigInt(l.unitMinor) };
    }),
    // The checkout's recurring shipping line is named after the shipping method, and taxed as shipping under Stripe Tax (start.ts sessionParams).
    ...(deliveryPriceMinor > 0n ? [{ product: { name: shippingName, ...(exclusiveTax ? { tax_code: SHIPPING_TAX_CODE } : {}) }, quantity: 1, unitMinor: deliveryPriceMinor }] : []),
  ];
}
const NO_CODES: ReadonlyMap<string, string> = new Map();
const NO_NON_TAXABLE: ReadonlySet<string> = new Set();
const sameItems = (a: Item[], b: Item[]) => JSON.stringify(a, (_k, v) => typeof v === "bigint" ? v.toString() : v) === JSON.stringify(b, (_k, v) => typeof v === "bigint" ? v.toString() : v);

/** An item the Stripe subscription holds: its price, and its product with the variant the product's metadata names (lineProductData; none for shipping). */
type LiveItem = { id: string; quantity: number; unitMinor: bigint; exclusiveTax: boolean; productId: string; variantId: string | null };

/** Every item the Stripe subscription holds, page after page (a retrieved subscription embeds its first 10 only). */
async function liveItems(stripe: StripePort, subscriptionId: string): Promise<LiveItem[]> {
  const out: LiveItem[] = [];
  for await (const i of stripe.listSubscriptionItems(subscriptionId, STRIPE_CLIENT_CALL)) {
    const product = i.price.product;
    const metadata = typeof product === "object" && "metadata" in product ? product.metadata : null;
    out.push({ id: i.id, quantity: i.quantity ?? 1, unitMinor: BigInt(i.price.unit_amount ?? 0), exclusiveTax: i.price.tax_behavior === "exclusive",
      productId: typeof product === "string" ? product : product.id, variantId: metadata?.variant_id ?? null });
  }
  return out;
}

/**
 * The Stripe product each line is billed on, when the items Stripe holds are provably the contract's: one item for each line, of the line's variant
 * (its product's metadata), quantity and unit price, and, for a delivery price above zero, one more of no variant at that price. Lines alike in all
 * three are interchangeable: either item bills the same. Null when that cannot be shown.
 */
function productsOfLines(lines: readonly DraftLine[], deliveryPriceMinor: bigint, live: readonly LiveItem[]): string[] | null {
  if (live.length !== itemCount(lines.length, deliveryPriceMinor)) return null;
  const left = [...live];
  const products: string[] = [];
  for (const l of lines) {
    const at = left.findIndex((i) => i.variantId === l.variantId && i.quantity === l.quantity && i.unitMinor === BigInt(l.unitMinor));
    if (at < 0) return null;
    products.push(left[at].productId);
    left.splice(at, 1);
  }
  const shipping = left[0];
  return !shipping || (shipping.variantId === null && shipping.quantity === 1 && shipping.unitMinor === deliveryPriceMinor) ? products : null;
}

/** Stripe's coupon for a contract's discount: its amount off the products the lines it names are billed on (applies_to.products), nothing else. */
async function makeCoupon(stripe: StripePort, discount: StripeCoupon, lines: readonly DraftLine[], products: readonly string[], keyBase: string): Promise<string> {
  const entitled = [...new Set(lines.flatMap((l, i) => (discount.lineIds.includes(l.lineId) ? [products[i]] : [])))];
  if (!entitled.length) throw new Error(`The discount ${discount.name} names none of the contract's lines`);
  return (await stripe.createCoupon({
    amount_off: minorAsNumber(discount.amountMinor), currency: discount.currency, duration: "forever", name: discount.name, metadata: discount.metadata, applies_to: { products: entitled },
  }, `sub-draft-${keyBase}-coupon`, STRIPE_CLIENT_CALL)).id;
}

/** Runs the one call that changes the Stripe subscription (commitDraft `ask`: it knows from then on that Stripe may have changed). */
type Ask = (call: () => Promise<unknown>) => Promise<void>;

/**
 * Makes the Stripe subscription bill the draft's items from its next invoice, priced as the checkout prices them, with no proration (the change
 * applies from the next cycle, as Shopify's contract edits do). Stripe takes at most 20 entries in one update and holds at most 20 items, deleted
 * entries counted or not: so each item it holds (`live`, every page) is changed in place to the draft's item at its place, the ones past the draft's
 * are deleted, and only the draft's past those are added. The update has as many entries as the larger of the two, never more than 20. Each call's
 * idempotency key is made from `keyBase` (the request and this run of it), so a call made again by this run makes its product or change once.
 * `alive` runs after each step: the caller holds a transaction open across these calls, and Postgres ends one that runs no statement for its idle limit.
 *
 * `discount`: a coupon is made for the new products of the lines it names (applies_to.products) and goes on in the same update, so Stripe never
 * bills these items with a coupon that names products it no longer holds (one that discounts nothing); "" takes Stripe's coupon off; undefined
 * leaves it, for a subscription that holds none. Returns the coupon made, or null.
 */
async function replaceStripeItems(stripe: StripePort, contract: ContractRow, live: readonly LiveItem[], lines: DraftLine[], taxCodes: ReadonlyMap<string, string>, nonTaxable: ReadonlySet<string>,
  deliveryPriceMinor: bigint, shippingName: string, keyBase: string, discount: StripeCoupon | "" | undefined, alive: () => Promise<unknown>, ask: Ask): Promise<string | null> {
  // Prices are tax-exclusive under Stripe Tax: the new items keep what the checkout gave the old ones.
  const exclusiveTax = live.some((i) => i.exclusiveTax);
  const items = itemsOf(lines, deliveryPriceMinor, shippingName, exclusiveTax, taxCodes, nonTaxable);
  if (items.length > STRIPE_MAX_RECURRING_ITEMS || live.length > STRIPE_MAX_RECURRING_ITEMS) refuse(null, TOO_MANY, "TOO_MANY_LINES");
  // At once, not one after another: the contract stays locked until the commit ends.
  const products = (await Promise.all(items.map((item, i) => stripe.createProduct(item.product, `sub-draft-${keyBase}-product-${i}`, STRIPE_CLIENT_CALL)))).map((p) => p.id);
  await alive();
  const couponId = discount ? await makeCoupon(stripe, discount, lines, products, keyBase) : null;
  if (couponId) await alive();
  const discounts = discount === undefined ? undefined : couponId ? [{ coupon: couponId }] : "";
  const currency = contract.currency.trim().toLowerCase();
  const recurring = recurringParams(contract);
  const entries: Stripe.SubscriptionUpdateParams.Item[] = [
    ...items.map((item, i) => ({
      ...(live[i] ? { id: live[i].id } : {}),
      quantity: item.quantity,
      price_data: { currency, product: products[i], unit_amount: minorAsNumber(item.unitMinor), ...(exclusiveTax ? { tax_behavior: "exclusive" as const } : {}), recurring },
    })),
    ...live.slice(items.length).map((i) => ({ id: i.id, deleted: true })),
  ];
  await ask(() => stripe.updateSubscription(stripeBillingId(contract), { items: entries, ...(discounts !== undefined ? { discounts } : {}), proration_behavior: "none" },
    `sub-draft-commit-${keyBase}`, STRIPE_CLIENT_CALL));
  return couponId;
}

/**
 * Puts a contract's new coupon on Stripe without changing an item: the coupon names the products Stripe bills the entitled lines on now
 * (productsOfLines), so the update carries no item entries at all. Returns the coupon made.
 */
async function attachCoupon(stripe: StripePort, contract: ContractRow, lines: readonly DraftLine[], products: readonly string[], keyBase: string, discount: StripeCoupon,
  alive: () => Promise<unknown>, ask: Ask): Promise<string> {
  const couponId = await makeCoupon(stripe, discount, lines, products, keyBase);
  await alive();
  await ask(() => stripe.updateSubscription(stripeBillingId(contract), { discounts: [{ coupon: couponId }], proration_behavior: "none" }, `sub-draft-commit-${keyBase}`, STRIPE_CLIENT_CALL));
  return couponId;
}

/**
 * What a commit of a draft is asked for, as governance decides, shows and keeps it: the status and next billing date it sets, which its policy is judged
 * on (governance/policy.ts affectedActions), and a digest of everything else the commit applies. The commit refuses a draft that is not this one any
 * more (sameCommit), so what was decided is what runs, however long an approval took.
 */
export type DraftCommit = { draftId: string; contractStatus?: "active" | "paused" | "cancelled"; nextBillingAt?: string; snapshot: string };

const pendingDiscountIds = async (q: Queryable, draft: DraftRow): Promise<string[]> => {
  const t = cm.subscriptionDiscounts;
  return (await q.select({ id: t.id }).from(t).where(and(eq(t.orgId, draft.orgId), eq(t.draftId, draft.id), eq(t.status, "pending")))).map((r) => r.id).sort();
};

export async function draftCommitOf(q: Queryable, draft: DraftRow): Promise<DraftCommit> {
  const staged = { ...(draft.contractStatus ? { contractStatus: draft.contractStatus } : {}), ...(draft.nextBillingAt ? { nextBillingAt: draft.nextBillingAt.toISOString() } : {}) };
  const snapshot = paramsDigest({
    ...(draft.deliveryMethod ? { deliveryMethod: draft.deliveryMethod } : {}),
    ...staged, baseVersion: draft.baseVersion, proposal: draft.proposal ?? null, note: draft.note, deliveryPriceMinor: draft.deliveryPriceMinor.toString(), customAttributes: draft.customAttributes ?? null,
    lines: draft.lines, removedDiscountIds: [...draft.removedDiscountIds].sort(), pendingDiscountIds: await pendingDiscountIds(q, draft),
  });
  return { draftId: draft.id, ...staged, snapshot };
}

/** Refuses a locked draft that is not what the commit was asked for. `asked` undefined: a caller with no governance request (a direct call). */
async function sameCommit(tx: Tx, draft: DraftRow, asked: DraftCommit | undefined): Promise<void> {
  if (asked && canonicalJson(asked) !== canonicalJson(await draftCommitOf(tx, draft))) {
    refuse(["draftId"], "This draft changed after its commit was asked for: commit it again", "INVALID");
  }
}

/** Whether the draft edits anything Stripe bills: a line in any field, the delivery price, or a discount applied or taken off. */
async function editsBilling(tx: Tx, draft: DraftRow, c: ContractRow): Promise<boolean> {
  const json = (lines: readonly DraftLine[]) => canonicalJson({ lines: normalizedLines(lines) });
  return json(draft.lines) !== json(contractDraftLines(c)) || draft.deliveryPriceMinor !== c.deliveryPriceMinor
    || draft.removedDiscountIds.length > 0 || (await pendingDiscountIds(tx, draft)).length > 0;
}

/** A Stripe event can record a status this draft sent after a lost reply. The retry may finish only while the original contract content still matches. */
async function movedByOwnChange(tx: Tx, orgId: string, draft: DraftRow | undefined, contract: ContractRow | undefined): Promise<boolean> {
  return !!draft && !!contract && draft.statusChangeSentAttempt !== null && draft.contractStatus !== null
    && contract.status === draft.contractStatus
    && (!draft.nextBillingAt || contract.nextBillingAt?.getTime() === draft.nextBillingAt.getTime())
    && contract.version === draft.baseVersion + 1
    && draft.baseDigest !== null && draft.baseDigest === await contractBaseDigest(tx, orgId, contract);
}

/** The draft and its contract when the draft can be committed now; otherwise the refusal. */
function committable(draft: DraftRow | undefined, contract: ContractRow | undefined, ownStatusChange: boolean): { draft: DraftRow; contract: ContractRow } {
  if (!draft) return refuse(["draftId"], "Subscription draft does not exist", "INVALID");
  if (draft.status === "committed") return refuse(["draftId"], "This draft is already committed", "COMMITTED");
  if (!contract || (!ownStatusChange && (contract.version !== draft.baseVersion || !editable(contract)))) {
    return refuse(["draftId"], "The subscription contract changed after this draft was made: make a new draft", "STALE_CONTRACT");
  }
  if (!draft.lines.length) return refuse(["draftId"], "A subscription contract needs at least one line", "INVALID_LINES");
  return { draft, contract };
}

/**
 * Commits a draft: Stripe's items when what Stripe bills changed, then the contract, its subscription_contracts/update event and the draft, together.
 *
 * The contract's row is locked from the check to the write, across Stripe's calls, so one commit of a contract runs at a time and nothing else writes the
 * contract in between: a second draft's commit waits and is then refused as stale before it asks Stripe anything, and a pause or a cancel that arrives
 * meanwhile writes after it (it changes Stripe's collection, not its items). The write cannot find the contract stale once Stripe has changed.
 *
 * The lock is held across Stripe's calls, so they are bounded: each step (the retrieve, the products made at once, the update) is one bounded call
 * (STRIPE_CLIENT_CALL: two tries of 10 s, each with a 3 s connect limit), and a `select 1` after each keeps the transaction under Postgres's idle limit
 * (30 s). A pause or resume that waits for the row longer than the lock timeout (5 s) fails before its Stripe change; a cancel fails after its own,
 * and Stripe's customer.subscription.updated then brings that state to the contract (syncContract). Either request can be run again.
 *
 * The draft's status and next billing date (planStagedChange) are judged whole before Stripe is asked to change anything, and sent last. As with the
 * pause, resume and cancel actions, a failure after Stripe took that change does not undo it there: a restore gives back the items and discount alone.
 * It ends with the outcome unknown, so the same request, or another commit of the draft, runs again, reads what Stripe holds and finishes.
 * `expected`: what governance let this request commit (DraftCommit).
 */
export async function commitDraft(db: Db, stripe: StripePort | undefined, orgId: string, draftId: string, requestId: string, tag: EnvironmentTag | undefined, now = new Date(), expected?: DraftCommit,
  app?: string): Promise<ContractRow> {
  const d = cm.subscriptionDrafts;
  const t = cm.subscriptionContracts;
  // Set just before the call that changes the Stripe subscription, and taken back when Stripe refused that call (it did not change): from there a
  // failure owes Stripe the contract's state (restoreStripe); before, the commit gives back what it began (undoBegin).
  const asked: { now: { contractId: string; items: boolean } | null } = { now: null };
  const made: MadeSubscription = {};
  // The draft revision sent to Stripe, and whether Stripe may hold its change while the contract does not.
  const change: { asked: { draftRevision: string } | null; unknown: boolean } = { asked: null, unknown: false };
  // An app's commit of a draft it does not own, or of a contract it no longer owns, writes nothing (not even the attempt below). Checked again under the locks.
  if (app !== undefined && !(await withTx(db, (tx) => ownsSubscriptionTarget(tx, orgId, app, { draftId }), { orgId, accessMode: "read only" }))) requireOwner(app, { appId: null });
  const local = await withTx(db, async (tx) => {
    const [seen] = await tx.select().from(d).where(and(eq(d.orgId, orgId), eq(d.id, draftId), eq(d.billingEngine, "archway_mit")));
    if (!seen) return;
    if (seen.proposal) return createContract(tx, undefined, orgId, draftId, tag, now, ["draftId"], made, null, expected, app);
    if (!seen.contractId) return refuse(["draftId"], "Subscription draft has no contract", "INVALID");
    await lockDraftCustomer(tx, orgId, { contractId: seen.contractId });
    const [locked] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, seen.contractId), eq(t.billingEngine, "archway_mit"))).for("update");
    const open = await lockOpenDraft(tx, orgId, draftId);
    requireDraftOwner(app, open, locked);
    const { contract: c } = committable(open, locked, false);
    if (open.expectedBillingRevision !== c.billingRevision) throw new WriteError(409, "The billing terms changed after the draft opened");
    await sameCommit(tx, open, expected);
    await checkMitEdit(tx, c);
    const status = open.contractStatus ?? c.status;
    if (status === "cancelled" && (open.deliveryMethod || await editsBilling(tx, open, c))) {
      return refuse(["draftId"], "Cannot change billing terms or shipping while cancelling a contract", "INVALID");
    }
    if (status === "active") await requireMitMethod(tx, orgId, c, now);
    if (open.nextBillingAt) {
      const problem = nextBillingProblem({ ...c, status }, open.nextBillingAt, now);
      if (problem) return refuse(["draftId"], problem.message, "INVALID");
    }
    if (open.deliveryMethod) {
      const [problem] = await destinationProblems(tx, orgId, c, open.deliveryMethod.address);
      if (problem) return refuse(["draftId"], problem, "INVALID");
    }
    if (status !== "cancelled") {
      const discounts = await planDraftDiscounts(tx, orgId, open, c, true, false, now);
      await discounts.write(null);
    }
    const [row] = await tx.update(t).set({
      status, pausedAt: status === "paused" ? c.pausedAt ?? now : null, cancelledAt: status === "cancelled" ? now : null,
      nextBillingAt: status === "cancelled" ? null : open.nextBillingAt ?? c.nextBillingAt,
      deliveryMethod: open.deliveryMethod ?? c.deliveryMethod, deliveryPriceMinor: open.deliveryPriceMinor,
      lines: open.lines, note: open.note, customAttributes: open.customAttributes ?? c.customAttributes,
      updatedAt: now, version: c.version + 1, billingRevision: c.billingRevision + 1,
    }).where(and(eq(t.orgId, orgId), eq(t.id, c.id))).returning();
    await tx.update(d).set({ status: "committed", committedAt: now, updatedAt: now }).where(and(eq(d.orgId, orgId), eq(d.id, open.id)));
    await queueContractEvent(tx, orgId, "subscription_contracts/update", row);
    await queueContractTransition(tx, orgId, c.status, row);
    if (row.status === "cancelled") await queueContractEvent(tx, orgId, "subscription_contracts/cancel", row);
    return row;
  }, { orgId });
  if (local) return local;
  requireStripeBilling(stripe);
  await refuseOversized(db, orgId, draftId);
  // Committed before Stripe is asked anything: a new contract's attempt, or a restore owed until this commit's own transaction clears it (beginCommit).
  const begun = await beginCommit(db, orgId, draftId, now);
  const { attempt, owedBefore, mark } = begun;
  // This run's keys: the same request run again (a stale claim) may send Stripe other parameters, so it asks with keys of its own.
  const run = mark ? `${requestId}-${mark.getTime()}` : requestId;
  const ask = (contractId: string, items: boolean): Ask => async (call) => {
    asked.now = { contractId, items };
    try {
      await call();
    } catch (error) {
      if (stripeRefused(error)) asked.now = null;
      throw error;
    }
  };
  try {
    return await withTx(db, async (tx) => {
      const [seen] = await tx.select({ contractId: d.contractId, proposal: d.proposal }).from(d).where(and(eq(d.orgId, orgId), eq(d.id, draftId)));
      if (seen?.proposal) return createContract(tx, stripe, orgId, draftId, tag, now, ["draftId"], made, attempt, expected, app);
      if (seen?.contractId) await lockDraftCustomer(tx, orgId, { contractId: seen.contractId });
      const [locked] = seen?.contractId ? await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, seen.contractId))).for("update") : [];
      const [rowAtLock] = await tx.select({ draft: d, revision: sql<string>`xmin::text` }).from(d).where(and(eq(d.orgId, orgId), eq(d.id, draftId))).for("update");
      const lockedDraft = rowAtLock?.draft;
      requireDraftOwner(app, lockedDraft, locked);
      const ownStatusChange = await movedByOwnChange(tx, orgId, lockedDraft, locked);
      const { draft: open, contract: c } = committable(lockedDraft, locked, ownStatusChange);
      stripeBillingId(c);
      await sameCommit(tx, open, expected);
      // A cancel ends Stripe's subscription, which takes no items or coupon after: a draft that cancels the contract edits none of what is billed.
      const cancelling = open.contractStatus === "cancelled";
      if (cancelling && await editsBilling(tx, open, c)) {
        return refuse(["draftId"], "A draft that cancels the contract cannot also change its lines, delivery price or discount", "INVALID");
      }
      // A cancelled contract ships nothing more: a new address on it would be stored for no delivery, and checked against Stripe Tax for nothing.
      if (cancelling && open.deliveryMethod) return refuse(["draftId"], "A draft that cancels the contract cannot also change its delivery address", "INVALID");
      // Judged before Stripe's items change, on the attempt this run took: only a draft that is not open has none, and it was refused above.
      if (open.deliveryMethod) {
        const [problem] = await destinationProblems(tx, orgId, c, open.deliveryMethod.address);
        if (problem) return refuse(["draftId"], problem, "INVALID");
        await checkDeliveryTax(tx, stripe, c, open.deliveryMethod);
      }
      const staged = await planStagedChange(tx, stripe, c, { status: open.contractStatus, nextBillingAt: open.nextBillingAt }, { draftId: open.id, attempt: attempt! }, now);
      const previousName = await shippingTitle(tx, c) ?? "Shipping";
      const shippingName = open.deliveryMethod?.title ?? previousName;
      // A commit of this contract that failed after Stripe changed and whose restore did not reach Stripe, or a run of this draft that began after this
      // one (the mark on the draft is not this run's) and may have changed Stripe: this commit sends all it bills, items and discount.
      const owed = owedBefore || open.stripeRestoreDueAt?.getTime() !== mark?.getTime() || (await tx.select({ id: d.id }).from(d)
        .where(and(eq(d.orgId, orgId), eq(d.contractId, c.id), ne(d.id, open.id), isNotNull(d.stripeRestoreDueAt)))).length > 0;
      // The discount the commit leaves on the contract, worked out before Stripe is asked anything (a refusal changes nothing), and its coupon.
      const itemsChanged = owed || !sameItems(itemsOf(open.lines, open.deliveryPriceMinor, shippingName, false, NO_CODES), itemsOf(c.lines, c.deliveryPriceMinor, previousName, false, NO_CODES));
      const linesChanged = itemsChanged || JSON.stringify(open.lines.map((l) => l.lineId)) !== JSON.stringify(contractLineIds(c));
      // None when the contract is cancelled: there is no next cycle to work a discount out for, and Stripe is not sent one.
      const discountPlan = cancelling ? null : await planDraftDiscounts(tx, orgId, open, c, linesChanged, owed, now);
      const alive = () => tx.execute(sql`select 1`);
      // Whether Stripe bills differently: the tax behaviour is the same on both sides, so it does not decide. A new coupon names the products it is
      // for: those Stripe bills the lines on now when its items are provably the contract's (no item changes), else new items in the same update.
      let couponId: string | null = null;
      if (discountPlan && (itemsChanged || discountPlan.newCoupon)) {
        const live = await liveItems(stripe, stripeBillingId(c));
        await alive();
        const coupon = discountPlan.stripe;
        const products = !itemsChanged && coupon ? productsOfLines(open.lines, open.deliveryPriceMinor, live) : null;
        couponId = products && coupon ? await attachCoupon(stripe, c, open.lines, products, run, coupon, alive, ask(c.id, false))
          : await replaceStripeItems(stripe, c, live, open.lines, await productTaxCodes(tx, orgId, open.lines.map((l) => l.productId)), await nonTaxableVariantIds(tx, orgId, open.lines.map((l) => l.variantId)), open.deliveryPriceMinor, shippingName, run, discountPlan.stripe, alive, ask(c.id, true));
      } else if (discountPlan?.detach) {
        await ask(c.id, false)(() => stripe.updateSubscription(stripeBillingId(c), { discounts: "", proration_behavior: "none" }, `sub-draft-commit-${run}`, STRIPE_CLIENT_CALL));
        await alive();
      }
      await discountPlan?.write(couponId);
      // The draft's status and next billing date, last, so that Stripe has changed as little as possible before the row is written.
      if (staged.send) {
        change.asked = { draftRevision: rowAtLock.revision };
        change.unknown = true;
        await staged.send(alive).catch((error: unknown) => {
          if (error instanceof WriteError) change.unknown = false; // Stripe refused it: nothing changed there
          throw error;
        });
        await alive();
      }
      // A draft opened before db/0789, or of a contract that reads its origin order's attributes, holds none: the contract keeps its own.
      const customAttributes = open.customAttributes ?? c.customAttributes;
      const [row] = await tx.update(t).set({ deliveryMethod: open.deliveryMethod ?? c.deliveryMethod, lines: open.lines, note: open.note, deliveryPriceMinor: open.deliveryPriceMinor, customAttributes, ...staged.set, updatedAt: now, version: staged.settled.version + 1 })
        .where(and(eq(t.orgId, orgId), eq(t.id, c.id))).returning();
      await queueContractEvent(tx, orgId, "subscription_contracts/update", row);
      await queueContractTransition(tx, orgId, c.status, row);
      if (row.status === "cancelled" && c.status !== "cancelled") await queueContractEvent(tx, orgId, "subscription_contracts/cancel", row);
      await tx.update(d).set({ status: "committed", committedAt: now, updatedAt: now, stripeRestoreDueAt: null, statusChangeSentAttempt: null }).where(and(eq(d.orgId, orgId), eq(d.id, open.id)));
      // Another draft's mark is cleared only once its run is taken for dead: a run still in flight may yet change Stripe, and its restore needs the mark.
      if (owed) await tx.update(d).set({ stripeRestoreDueAt: null })
        .where(and(eq(d.orgId, orgId), eq(d.contractId, c.id), lte(d.stripeRestoreDueAt, new Date(Date.now() - DEAD_AFTER_MS))));
      return row;
    }, { orgId });
  } catch (error) {
    if (change.asked && change.unknown && attempt !== null) await recordStatusChangeSent(db, orgId, draftId, attempt, change.asked.draftRevision).catch(() => {});
    if (asked.now) await restoreStripe(db, stripe, orgId, draftId, asked.now, `${run}-restore`, mark).catch(() => {});
    else if (!made.asked) await undoBegin(db, orgId, draftId, begun, change.asked !== null).catch(() => {});
    if (made.asked) await abandonSubscription(db, stripe, orgId, draftId, made);
    if (change.unknown) throw Object.assign(new WriteError(502, "The subscription's status or date change outcome is unknown. Retry the same request."), { outcomeUnknown: true, cause: error });
    throw error;
  }
}

/** Compare the locked row's xmin before compensation writes the draft, so a late failure handler cannot mark a later edit or commit. */
async function recordStatusChangeSent(db: Db, orgId: string, draftId: string, attempt: number, draftRevision: string): Promise<void> {
  const d = cm.subscriptionDrafts;
  await withTx(db, (tx) => tx.update(d).set({ statusChangeSentAttempt: attempt })
    .where(and(eq(d.orgId, orgId), eq(d.id, draftId), eq(d.status, "open"), sql`xmin::text = ${draftRevision}`)), { orgId });
}

/**
 * Refused before anything is written or asked: a commit whose update would send Stripe more item entries than it takes (one for each item the contract
 * bills now, changed in place or deleted, and one for each item the draft adds: replaceStripeItems).
 */
async function refuseOversized(db: Db, orgId: string, draftId: string): Promise<void> {
  const d = cm.subscriptionDrafts;
  const t = cm.subscriptionContracts;
  const [row] = await withTx(db, (tx) => tx.select({ lines: d.lines, delivery: d.deliveryPriceMinor, contractLines: t.lines, contractDelivery: t.deliveryPriceMinor })
    .from(d).innerJoin(t, and(eq(t.orgId, d.orgId), eq(t.id, d.contractId))).where(and(eq(d.orgId, orgId), eq(d.id, draftId))), { orgId });
  if (row && Math.max(itemCount(row.lines.length, row.delivery), itemCount(row.contractLines.length, row.contractDelivery)) > STRIPE_MAX_RECURRING_ITEMS) {
    refuse(["draftId"], TOO_MANY, "TOO_MANY_LINES");
  }
}

async function shippingTitle(tx: Tx, c: ContractRow): Promise<string | null> {
  if (c.deliveryMethod?.title != null) return c.deliveryMethod.title;
  const [origin] = c.originOrderId ? await tx.select({ shippingMethod: cm.orders.shippingMethod }).from(cm.orders)
    .where(and(eq(cm.orders.orgId, c.orgId), eq(cm.orders.id, c.originOrderId))) : [];
  return (origin?.shippingMethod as { title?: string } | null)?.title ?? null;
}

/**
 * A commit that failed before Stripe was asked anything gives back what beginCommit wrote, so a refusal changes nothing: the restore mark as it was
 * before (none, or the one an earlier failure of the draft owes), only while the mark is still its own (a later commit of the draft that began
 * since owes its own restore, and may have changed Stripe); and its attempt, unless a Stripe call used it (`attemptUsed`: the status or date change was
 * asked for, whose key carries it), only while no later commit took the next one.
 */
async function undoBegin(db: Db, orgId: string, draftId: string, begun: Begun, attemptUsed: boolean): Promise<void> {
  const d = cm.subscriptionDrafts;
  const open = and(eq(d.orgId, orgId), eq(d.id, draftId), eq(d.status, "open"));
  const { attempt, mark, before } = begun;
  if (attempt !== null && !attemptUsed) await withTx(db, (tx) => tx.update(d).set({ createAttempt: attempt }).where(and(open, eq(d.createAttempt, attempt + 1))), { orgId });
  if (mark) await withTx(db, (tx) => tx.update(d).set({ stripeRestoreDueAt: before }).where(and(open, eq(d.stripeRestoreDueAt, mark))), { orgId });
}

/**
 * After a commit failed with Stripe changed and the database not: Stripe is given back what the contract bills, its items (when the commit sent
 * items) and its discount. The restore was owed before Stripe was asked (beginCommit): if this one does not reach Stripe, or the process never gets
 * here, the contract's next commit sends everything (commitDraft `owed`). Under the contract's lock, and only while the draft still owes it (a commit
 * whose answer was lost has committed and owes nothing), the restore, keyed by this run of the request (`keyBase`). It clears only its own mark: a
 * later commit of the draft that began since owes its own restore, for a change it may make after this one. A failure here is left to that next
 * commit.
 */
async function restoreStripe(db: Db, stripe: StripePort, orgId: string, draftId: string, asked: { contractId: string; items: boolean }, keyBase: string, mark: Date | null): Promise<void> {
  const d = cm.subscriptionDrafts;
  const t = cm.subscriptionContracts;
  await withTx(db, async (tx) => {
    const [c] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, asked.contractId))).for("update");
    const [owes] = await tx.select({ id: d.id }).from(d).where(and(eq(d.orgId, orgId), eq(d.id, draftId), eq(d.status, "open"), isNotNull(d.stripeRestoreDueAt)));
    if (!owes) return;
    const live = await renewalDiscount(tx, orgId, c.id);
    const alive = () => tx.execute(sql`select 1`);
    if (asked.items) {
      // New products: the contract's coupon is made again for them (its own names the products the failed commit took away).
      const lines = contractDraftLines(c);
      const items = await liveItems(stripe, stripeBillingId(c));
      await alive();
      const couponId = await replaceStripeItems(stripe, c, items, lines, await productTaxCodes(tx, orgId, lines.map((l) => l.productId)), await nonTaxableVariantIds(tx, orgId, lines.map((l) => l.variantId)), c.deliveryPriceMinor, await shippingTitle(tx, c) ?? "Shipping", keyBase, live ? couponOf(orgId, live, c.currency) : "", alive,
        (call) => call().then(() => {}));
      if (live && couponId) await tx.update(cm.subscriptionDiscounts).set({ stripeCouponId: couponId }).where(and(eq(cm.subscriptionDiscounts.orgId, orgId), eq(cm.subscriptionDiscounts.id, live.id)));
    } else {
      // The commit sent no items: the coupon Stripe held before it still names the products Stripe holds.
      const discounts = live?.stripeCouponId ? [{ coupon: live.stripeCouponId }] : "" as const;
      await stripe.updateSubscription(stripeBillingId(c), { discounts, proration_behavior: "none" }, `sub-draft-commit-${keyBase}`, STRIPE_CLIENT_CALL);
    }
    if (mark) await tx.update(d).set({ stripeRestoreDueAt: null }).where(and(eq(d.orgId, orgId), eq(d.id, draftId), eq(d.stripeRestoreDueAt, mark)));
  }, { orgId });
}

// ---- a new contract (subscriptionContractCreate, subscriptionContractAtomicCreate) -------------------

/** What a new contract asks for, as the Admin API parsed it: a proposal whose card may be missing, and the draft's note and delivery price. */
export type NewContract = Omit<ContractProposal, "paymentMethodId" | "pendingDiscount"> & { billingEngine?: "archway_mit" | "stripe_billing"; paymentMethodId: string | null; note: string | null; deliveryPriceMinor: string; customAttributes?: Attribute[] };

/** The shipping item's name on Stripe and on each renewal order: the delivery option's title, as the checkout names it after the shipping method. */
const shippingNameOf = (method: ContractRow["deliveryMethod"]) => method?.title ?? "Shipping";

/** The contract a draft of a new contract would make, as the draft's view and its line checks read it. It has no id, checkout or Stripe subscription yet. */
export function proposedContract(draft: DraftRow, p: ContractProposal): ContractRow {
  return {
    paymentProvider: draft.paymentProvider, providerAccountId: draft.providerAccountId, merchantAccountId: draft.merchantAccountId,
    billingEngine: draft.billingEngine ?? "stripe_billing", billingRevision: 1, nextCycleIndex: 0,
    providerSubscriptionId: null, providerCustomerId: null, providerPaymentMethodId: null, providerPaymentMethodSyncedAt: null, customerPaymentMethodId: null,
    orgId: draft.orgId, id: draft.id, legacyId: 0n, customerId: p.customerId, status: "active", currency: p.currency, taxesIncluded: false, stripeSubscriptionId: null, stripeCustomerId: null, stripePaymentMethodId: null, stripePaymentMethodSyncedAt: null,
    checkoutId: null, originOrderId: null, billingInterval: p.billingInterval, billingIntervalCount: p.billingIntervalCount, deliveryInterval: p.deliveryInterval,
    deliveryIntervalCount: p.deliveryIntervalCount, lines: draft.lines, deliveryPriceMinor: draft.deliveryPriceMinor, note: draft.note, customAttributes: draft.customAttributes ?? [], nextBillingAt: new Date(p.nextBillingAt),
    skippedDates: [], pausedAt: null, cancelledAt: null, lastPaymentStatus: null, lastBillingError: null, cyclesBilled: 0, createdAt: draft.createdAt, updatedAt: draft.updatedAt,
    version: 0, deliveryMethod: p.deliveryMethod, appId: draft.appId,
  };
}

/** Stripe's and plans.ts's bound on an interval count. */
const INTERVAL_COUNT_MAX = 365;
const CARD = ["input", "contract", "paymentMethodId"];

/**
 * Checks a new contract against the shop's data, at the draft and again at the commit: the customer is there and not erased, the card is theirs and
 * not removed, the policies bill what Archway ships, the next billing date is one Stripe can hold a trial to, and the currency is one the shop bills
 * subscriptions in (billedCurrencies). The first failure is refused with Shopify's SubscriptionDraftErrorCode. Returns the card.
 */
async function checkNewContract(tx: Tx, orgId: string, p: Omit<NewContract, "note" | "deliveryPriceMinor" | "customAttributes">, now: Date) {
  const [customer] = await tx.select({ redactedAt: cm.customers.redactedAt, taxExempt: cm.customers.taxExempt }).from(cm.customers).where(and(eq(cm.customers.orgId, orgId), eq(cm.customers.id, p.customerId)));
  if (!customer) return refuse(["input", "customerId"], "Customer does not exist", "CUSTOMER_DOES_NOT_EXIST");
  // Archway's Admin API shows an erased customer as DISABLED (Customer.state): Shopify's code for one is CUSTOMER_REDACTED.
  if (customer.redactedAt) return refuse(["input", "customerId"], "This customer was erased", "CUSTOMER_REDACTED");
  if (!p.paymentMethodId) return refuse(CARD, "A new subscription contract needs the customer's saved card", "MISSING_CUSTOMER_PAYMENT_METHOD");
  const m = cm.customerPaymentMethods;
  const [card] = await tx.select().from(m).where(and(eq(m.orgId, orgId), eq(m.id, p.paymentMethodId)));
  if (!card) return refuse(CARD, "Customer payment method does not exist", "MISSING_CUSTOMER_PAYMENT_METHOD");
  if (card.customerId !== p.customerId) return refuse(CARD, "The payment method belongs to another customer", "CUSTOMER_MISMATCH");
  const mit = p.billingEngine === "archway_mit" || (!p.billingEngine && card.paymentProvider && card.paymentProvider !== "stripe");
  if (!mit && (!card.stripeCustomerId || !card.stripePaymentMethodId || (card.paymentProvider && card.paymentProvider !== "stripe"))) {
    return refuse(CARD, "Stripe Billing needs a Stripe payment method", "MISSING_CUSTOMER_PAYMENT_METHOD");
  }
  if (card.revokedAt) return refuse(CARD, "This card was removed from the customer", "MISSING_CUSTOMER_PAYMENT_METHOD");
  for (const [name, count] of [["billingPolicy", p.billingIntervalCount], ["deliveryPolicy", p.deliveryIntervalCount]] as const) {
    if (!Number.isInteger(count) || count < 1 || count > INTERVAL_COUNT_MAX) {
      return refuse(["input", "contract", name, "intervalCount"], `The interval count must be from 1 to ${INTERVAL_COUNT_MAX}`, "NOT_IN_RANGE");
    }
  }
  // Shopify's rule: the billing interval is a whole number of delivery intervals (a prepaid plan delivers several times a bill). Archway's: one
  // delivery per bill, as a selling plan's must be (plans.ts planInput): each invoice makes one order.
  const delivery = ["input", "contract", "deliveryPolicy"];
  if (p.deliveryInterval !== p.billingInterval || p.billingIntervalCount % p.deliveryIntervalCount !== 0) {
    return refuse(delivery, "The delivery policy interval must be a multiple of the billing policy interval", "DELIVERY_MUST_BE_MULTIPLE_OF_BILLING");
  }
  if (p.deliveryIntervalCount !== p.billingIntervalCount) return refuse(delivery, "The delivery policy must equal the billing policy: each invoice is one delivery", "INVALID");
  const at = new Date(p.nextBillingAt).getTime();
  const date = ["input", "nextBillingDate"];
  if (Number.isNaN(at)) return refuse(date, "The next billing date is not a date", "INVALID_BILLING_DATE");
  if (at <= now.getTime()) return refuse(date, "The next billing date must be in the future", "INVALID_BILLING_DATE");
  // The first charge waits for a Stripe trial, which ends within 730 days.
  if (at > now.getTime() + NEXT_BILLING_MAX_MS) return refuse(date, "The next billing date must be within 730 days", "INVALID_BILLING_DATE");
  const [shop] = await tx.select({ currency: cm.shops.currency, taxMode: cm.shops.taxMode }).from(cm.shops).where(eq(cm.shops.orgId, orgId));
  const billed = shop ? await billedCurrencies(tx, orgId, shop.currency.trim()) : [];
  if (!billed.includes(p.currency)) return refuse(["input", "currencyCode"], `The shop bills subscriptions in ${billed.join(", ")} only`, "CURRENCY_NOT_ENABLED");
  // On a Stripe Tax shop the subscription is made with Stripe's automatic tax (createContract), as a checkout's is. A tax-exempt customer's is made
  // without it, as their checkout is (src/pricing/load.ts: tax mode none): no tax is charged on its invoices.
  if (mit) {
    await requireMitMethod(tx, orgId, { ...card, customerPaymentMethodId: card.id, billingEngine: "archway_mit" }, now);
  }
  const stripeTax = !mit && shop?.taxMode === "stripe_tax" && !customer.taxExempt;
  if (stripeTax) refuseUntaxedAddress(p.deliveryMethod);
  return { card, stripeTax, mit };
}

/**
 * The currencies a new contract may bill in: the shop's own, then each one an enabled market sells in that the checkout takes and that has a stored rate
 * from the shop currency. A renewal order in a market currency records its shop-currency amounts at the rate stored for its invoice's date
 * (webhooks.ts renewalTerms), so a currency with no rate stored is never billed.
 */
async function billedCurrencies(tx: Tx, orgId: string, shopCurrency: string): Promise<string[]> {
  const rated = await ratedCurrencies(tx, orgId, shopCurrency);
  const marketed = (await readMarkets(tx, orgId)).filter((m) => m.enabled && !m.isPrimary).map((m) => m.currency.trim());
  return [shopCurrency, ...new Set(marketed.filter((c) => c !== shopCurrency && rated.has(c) && supportsCheckoutCurrency(c)).sort())];
}

const ADDRESS = ["input", "contract", "deliveryMethod", "shipping", "address"];

/**
 * On a Stripe Tax shop, a delivery address that names no country, or no postal code where the country's addresses have one (the checkout's address
 * formats, src/checkout/address-format.ts), is refused: Stripe Tax needs at least that much to place an address (docs.stripe.com/tax/customer-locations).
 * Stripe works out a subscription's tax from its Stripe customer's location, not from this address (refuseTaxedElsewhere holds the two together).
 */
function refuseUntaxedAddress(method: cm.ContractDeliveryMethod | null, field = ADDRESS): void {
  const address = method?.address;
  if (!address) return;
  const country = address.countryCode?.trim().toUpperCase();
  // A draft commit's refusal names the draft alone: it has no address field to point into.
  const at = (leaf: string) => (field.length === 1 && field[0] === "draftId" ? field : [...field, leaf]);
  if (!country) refuse(at("countryCode"), "On a Stripe Tax shop, a subscription's delivery address needs a country", "INVALID");
  else if (addressFormat(country).required.includes("postalCode") && !address.zip?.trim()) {
    refuse(at("zip"), `On a Stripe Tax shop, a subscription's delivery address needs a postal code in ${country}`, "INVALID");
  }
}

/** Stripe taxes renewals at the shared customer location. Never move other contracts by writing that customer. */
async function checkDeliveryTax(tx: Tx, stripe: StripePort, c: ContractRow, method: cm.ContractDeliveryMethod) {
  // A tax-exempt customer is taxed nowhere, whichever way the contract was made (as orders/update.ts refuseTaxRegionChange skips them).
  const [customer] = await tx.select({ taxExempt: cm.customers.taxExempt }).from(cm.customers).where(and(eq(cm.customers.orgId, c.orgId), eq(cm.customers.id, c.customerId)));
  if (!customer || customer.taxExempt) return;
  const [source] = c.checkoutId
    ? await tx.select({ taxMode: cm.checkouts.taxMode }).from(cm.checkouts).where(and(eq(cm.checkouts.orgId, c.orgId), eq(cm.checkouts.id, c.checkoutId)))
    : await tx.select({ taxMode: cm.shops.taxMode }).from(cm.shops).where(eq(cm.shops.orgId, c.orgId));
  if (source?.taxMode !== "stripe_tax") return;
  // subscriptionDraftCommit takes only the draft's id: its refusals point there, as createContract's do (atDraft).
  const address = ["draftId"];
  refuseUntaxedAddress(method, address);
  const { stripeCustomerId, stripePaymentMethodId } = c;
  if (!stripeCustomerId) return refuse(address, NO_TAX_LOCATION, "INVALID");
  await refuseTaxedElsewhere(stripe, { stripeCustomerId, stripePaymentMethodId }, method, { address, card: address });
}

const fold = (v: string | null | undefined) => (v ?? "").replace(/\s+/g, "").toUpperCase();

/**
 * On a Stripe Tax shop, Stripe taxes a subscription where its Stripe customer is (docs.stripe.com/tax/customer-locations: the customer's shipping
 * address, else their address, else the card's billing address), not at the contract's delivery address, which never reaches Stripe. That customer
 * is shared by every contract and checkout of the person, so Archway does not write to it: it reads it, and refuses (before anything is made at
 * Stripe) a contract whose delivery address is in another country or province or state (by its code or its name: checkout/address-format.ts
 * sameProvince), or has another postal code (compared without case or spaces), so no renewal is taxed for a place it does not ship to. With no location at all, it is refused on the card, as Stripe would refuse it.
 * A contract that ships nothing (no delivery address) needs only a location. `fields`: where each refusal is, by the mutation's own input.
 */
async function refuseTaxedElsewhere(stripe: StripePort, card: { stripeCustomerId: string; stripePaymentMethodId: string | null }, method: cm.ContractDeliveryMethod | null,
  fields: { address: string[]; card: string[] }): Promise<void> {
  const at = await stripe.customerTaxAddress(card.stripeCustomerId, card.stripePaymentMethodId, STRIPE_CLIENT_CALL);
  if (!at) return refuse(fields.card, NO_TAX_LOCATION, "INVALID");
  const address = method?.address;
  if (!address) return;
  const differ = [
    fold(at.address.country) !== fold(address.countryCode) && "country",
    !sameProvince(address.countryCode, at.address.state, address.provinceCode ?? address.province) && "province or state",
    fold(at.address.postalCode) !== fold(address.zip) && "postal code",
  ].filter(Boolean);
  if (!differ.length) return;
  const where = at.source === "shipping" ? "shipping address" : at.source === "address" ? "address" : "card's billing address";
  refuse(fields.address, `On a Stripe Tax shop, Stripe taxes this subscription at the customer's ${where} in Stripe, and its ${differ.join(" and ")} is not this delivery address's. `
    + "Every renewal would be taxed for the wrong place. Use the address Stripe has for the customer. The Stripe customer is shared: changing its "
    + "location changes the tax on every other subscription of that customer, so to ship elsewhere use a separate Stripe customer or ask a person "
    + "who looks after the Stripe account", "INVALID");
}

const NO_TAX_LOCATION = "Stripe Tax cannot tell where this customer is: their Stripe customer needs an address, or this card a billing address, with a country and a postal code";

/** Opens a draft of a new contract after checking it. The customer is held first (src/customer/holders.ts): the draft names them and keeps their address. */
export async function openNewDraft(tx: Tx, orgId: string, input: NewContract, now: Date, app?: string): Promise<DraftRow> {
  await lockHolders(tx, orgId, { ids: [input.customerId] });
  const { note, deliveryPriceMinor, paymentMethodId, customAttributes, billingEngine: _engine, ...rest } = input;
  const { card, mit } = await checkNewContract(tx, orgId, input, now);
  const proposal: ContractProposal = { ...rest, paymentMethodId: paymentMethodId!, nextBillingAt: new Date(Math.floor(new Date(input.nextBillingAt).getTime() / 1000) * 1000).toISOString() };
  const [draft] = await tx.insert(cm.subscriptionDrafts).values({
    ...(mit ? { billingEngine: "archway_mit", paymentProvider: card.paymentProvider,
      providerAccountId: card.providerAccountId, merchantAccountId: card.merchantAccountId } : {}),
    orgId, id: randomUUID(), contractId: null, baseVersion: 0, status: "open", note, deliveryPriceMinor: BigInt(deliveryPriceMinor), lines: [], removedLines: [], proposal,
    customAttributes: customAttributes ?? [], createdAt: now, updatedAt: now, appId: app ?? null,
  }).returning();
  return draft;
}

/**
 * Commits a draft of a new contract in the caller's transaction: the customer is held, then the draft's row, so a second commit waits and is then
 * refused as COMMITTED with no Stripe call. Under the lock the customer and card are checked again. Stripe first: the products and a subscription on the
 * customer's card, on trial until the next billing date (nothing is charged now; the first charge is that date, as setNextBillingDate moves one), each
 * keyed by the draft, so any number of commits of it makes one subscription. Then the contract, the draft's commit and one subscription_contracts/create.
 * `deliveryField`: where a missing delivery method is refused.
 */
export async function createContract(tx: Tx, stripe: StripePort | undefined, orgId: string, draftId: string, tag: EnvironmentTag | undefined, now: Date, deliveryField: string[],
  made: MadeSubscription, attempt: number | null, expected?: DraftCommit, app?: string): Promise<ContractRow> {
  await lockDraftCreate(tx, orgId, draftId);
  const d = cm.subscriptionDrafts;
  const [peek] = await tx.select({ proposal: d.proposal }).from(d).where(and(eq(d.orgId, orgId), eq(d.id, draftId)));
  if (!peek?.proposal) return refuse(["draftId"], "Subscription draft does not exist", "INVALID");
  await lockHolders(tx, orgId, { ids: [peek.proposal.customerId] });
  const [draft] = await tx.select().from(d).where(and(eq(d.orgId, orgId), eq(d.id, draftId))).for("update");
  if (draft.status === "committed") return refuse(["draftId"], "This draft is already committed", "COMMITTED");
  requireOwner(app, draft);
  await sameCommit(tx, draft, expected);
  if (!draft.lines.length) return refuse(["draftId"], "A subscription contract needs at least one line", "INVALID_LINES");
  const p = draft.proposal!;
  const { card, stripeTax } = await checkNewContract(tx, orgId, { ...p, billingEngine: draft.billingEngine === "archway_mit" ? "archway_mit" : "stripe_billing" }, now);
  if (!p.deliveryMethod && draft.lines.some((l) => l.requiresShipping)) {
    return refuse(deliveryField, "The delivery method can't be blank when a line requires shipping", "DELIVERY_METHOD_REQUIRED");
  }
  if (draft.billingEngine === "archway_mit") {
    if (card.paymentProvider !== draft.paymentProvider || card.providerAccountId !== draft.providerAccountId
      || card.merchantAccountId !== draft.merchantAccountId) throw new WriteError(409, "The payment method route changed");
    const [legacyId] = await allocateLegacyIds(tx, orgId);
    const [row] = await tx.insert(cm.subscriptionContracts).values({
      ...proposedContract(draft, p), id: randomUUIDv7(), legacyId, version: 1, createdAt: now, updatedAt: now,
      customerPaymentMethodId: card.id, providerCustomerId: card.providerCustomerId, providerPaymentMethodId: card.providerPaymentMethodId,
      providerPaymentMethodSyncedAt: now,
    }).returning();
    if (p.pendingDiscount) {
      const open = { ...draft, proposal: null, contractId: row.id };
      await applyDiscountCode(tx, orgId, open, row, p.pendingDiscount.code, now, p.pendingDiscount.id);
      const discounts = await planDraftDiscounts(tx, orgId, open, row, true, false, now);
      await discounts.write(null);
    }
    await tx.update(d).set({ status: "committed", committedAt: now, updatedAt: now, contractId: row.id }).where(and(eq(d.orgId, orgId), eq(d.id, draft.id)));
    await queueContractEvent(tx, orgId, "subscription_contracts/create", row);
    return row;
  }
  requireStripeBilling(stripe);
  if (!card.stripeCustomerId || !card.stripePaymentMethodId) return refuse(CARD, "Stripe Billing needs a Stripe payment method", "MISSING_CUSTOMER_PAYMENT_METHOD");
  // A commit of a draft names only the draft (`deliveryField` is ["draftId"]): its refusals are there, not on fields it does not have.
  const atDraft = deliveryField.length === 1 && deliveryField[0] === "draftId";
  const taxFields = atDraft ? { address: deliveryField, card: deliveryField } : { address: ADDRESS, card: CARD };
  const route = await stripeConnection(tx, orgId, paymentsFor(orgId).livemode);
  if (!route) return refuse(taxFields.card, "Stripe Billing needs a registered Stripe account", "INVALID");
  await assertStripeRoute(tx, orgId, card, route);
  if (stripeTax) await refuseTaxedElsewhere(stripe, { ...card, stripeCustomerId: card.stripeCustomerId }, p.deliveryMethod, taxFields);
  // On a Stripe Tax shop each price is tax-exclusive and the shipping item carries Stripe's shipping tax code, as at checkout (start.ts sessionParams).
  const taxCodes = stripeTax ? await productTaxCodes(tx, orgId, draft.lines.map((l) => l.productId)) : NO_CODES;
  const nonTaxable = stripeTax ? await nonTaxableVariantIds(tx, orgId, draft.lines.map((l) => l.variantId)) : NO_NON_TAXABLE;
  const items = itemsOf(draft.lines, draft.deliveryPriceMinor, shippingNameOf(p.deliveryMethod), stripeTax, taxCodes, nonTaxable);
  if (items.length > STRIPE_MAX_RECURRING_ITEMS) return refuse(["draftId"], TOO_MANY, "TOO_MANY_LINES");
  const alive = () => tx.execute(sql`select 1`);
  // This commit's attempt, which no other commit of the draft has: a subscription an earlier commit made is never Stripe's answer to this one.
  if (attempt === null) throw new Error(`The commit of draft ${draft.id} reserved no attempt`);
  const key = `sub-create-${draft.id}${attempt ? `-${attempt}` : ""}`;
  const products = await Promise.all(items.map((item, i) => stripe.createProduct(item.product, `${key}-product-${i}`, STRIPE_CLIENT_CALL)));
  await alive();
  const currency = p.currency.toLowerCase();
  const recurring = recurringParams(p);
  const nextBillingAt = new Date(p.nextBillingAt);
  made.asked = { attempt };
  const sub = await stripe.createSubscription({
    customer: card.stripeCustomerId, default_payment_method: card.stripePaymentMethodId,
    items: items.map((item, i) => ({ quantity: item.quantity, price_data: {
      currency, product: products[i].id, unit_amount: minorAsNumber(item.unitMinor), ...(stripeTax ? { tax_behavior: "exclusive" as const } : {}), recurring,
    } })),
    ...(stripeTax ? { automatic_tax: { enabled: true } } : {}),
    trial_end: nextBillingAt.getTime() / 1000, proration_behavior: "none",
    // What Stripe's events for it need: the org (webhooks.ts applySubscriptionEvent, applyInvoicePaid), this environment's tag, and the draft, by
    // which an event for a subscription that has no contract is told from one whose commit is still running (settleOrphanSubscription).
    metadata: { org_id: orgId, subscription_draft_id: draft.id, ...(tag ? tagMetadata(tag) : {}) },
  }, key, STRIPE_CLIENT_CALL).catch((error: unknown) => {
    // Stripe Tax places the subscription by its customer's address, else its card's billing address; with neither it refuses the subscription
    // (HTTP 400). Nothing was made: the next commit asks again under a key of its own (beginCommit).
    if ((error as { code?: unknown } | null)?.code === "customer_tax_location_invalid") {
      return refuse(taxFields.card, NO_TAX_LOCATION, "INVALID");
    }
    throw error;
  });
  made.subscriptionId = sub.id;
  await alive();
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const t = cm.subscriptionContracts;
  const [row] = await tx.insert(t).values({
    paymentProvider: "stripe", providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId,
    providerSubscriptionId: sub.id, providerCustomerId: card.stripeCustomerId, providerPaymentMethodId: card.stripePaymentMethodId, providerPaymentMethodSyncedAt: now,
    orgId, id: randomUUIDv7(), legacyId, customerId: p.customerId, status: "active", currency: p.currency, stripeSubscriptionId: sub.id, stripeCustomerId: card.stripeCustomerId,
    stripePaymentMethodId: card.stripePaymentMethodId, stripePaymentMethodSyncedAt: now, checkoutId: null, originOrderId: null, billingInterval: p.billingInterval, billingIntervalCount: p.billingIntervalCount, deliveryInterval: p.deliveryInterval,
    deliveryIntervalCount: p.deliveryIntervalCount, lines: draft.lines, note: draft.note, deliveryPriceMinor: draft.deliveryPriceMinor, deliveryMethod: p.deliveryMethod,
    customAttributes: draft.customAttributes ?? [], nextBillingAt, lastPaymentStatus: null, cyclesBilled: 0, createdAt: now, updatedAt: now,
    // The app whose draft it was owns the contract; a person's draft makes the shop's.
    appId: draft.appId,
  }).returning();
  await tx.update(d).set({ status: "committed", committedAt: now, updatedAt: now, contractId: row.id }).where(and(eq(d.orgId, orgId), eq(d.id, draft.id)));
  await queueContractEvent(tx, orgId, "subscription_contracts/create", row);
  return row;
}

/** What a new contract's commit asked Stripe for: set before the subscription is asked for, and its id once Stripe answered. */
export type MadeSubscription = { asked?: { attempt: number }; subscriptionId?: string };

/**
 * Held by a new contract's commit from its start to its end, and by Stripe's event for a subscription that names the draft and has no contract: the
 * event waits for a commit that is still running instead of taking its subscription for an orphan. A transaction-level advisory lock.
 */
const lockDraftCreate = (tx: Tx, orgId: string, draftId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`sub-create:${orgId}:${draftId}`}, 0))`);

/**
 * What a commit writes in a transaction of its own that has committed before Stripe is asked anything, so that it holds whatever happens to the
 * commit after (a crash, a lost connection, a failed failure handler):
 *   any draft: the commit takes the next attempt. The keys of a new contract's subscription, and of an existing one's status or date change, carry it,
 *     so no commit gets Stripe's replay of a subscription another commit made (and that may since be cancelled), or of a change since undone.
 *     `attempt`: the one taken.
 *   an existing contract's draft: a restore is owed (stripe_restore_due_at), cleared by the commit's own transaction; until then the contract's next
 *     commit sends Stripe all the contract bills. Each commit writes a mark of its own (later than the one it found, so no two commits of the draft
 *     write the same), which only its own undo may take back (undoBegin). `before`: the mark an earlier failed commit of this draft left, if any.
 * A draft that is not open is left as it is: its commit refuses it.
 */
type Begun = { attempt: number | null; owedBefore: boolean; mark: Date | null; before: Date | null };
async function beginCommit(db: Db, orgId: string, draftId: string, now: Date): Promise<Begun> {
  const d = cm.subscriptionDrafts;
  return withTx(db, async (tx) => {
    const [row] = await tx.select({ attempt: d.createAttempt, proposal: d.proposal, due: d.stripeRestoreDueAt }).from(d)
      .where(and(eq(d.orgId, orgId), eq(d.id, draftId), eq(d.status, "open"))).for("update");
    if (!row) return { attempt: null, owedBefore: false, mark: null, before: null };
    const mine = and(eq(d.orgId, orgId), eq(d.id, draftId));
    if (row.proposal) {
      await tx.update(d).set({ createAttempt: row.attempt + 1 }).where(mine);
      return { attempt: row.attempt, owedBefore: false, mark: null, before: null };
    }
    const mark = new Date(Math.max(now.getTime(), Date.now(), (row.due?.getTime() ?? 0) + 1));
    await tx.update(d).set({ createAttempt: row.attempt + 1, stripeRestoreDueAt: mark }).where(mine);
    return { attempt: row.attempt, owedBefore: row.due !== null, mark, before: row.due };
  }, { orgId });
}

/**
 * After a new contract's commit failed with Stripe asked for its subscription: the subscription is cancelled when its id is known and, once no commit
 * of the draft runs, no contract holds it (settleOrphanSubscription: a commit whose answer was lost, or another commit of the draft, may hold it).
 * No retry reuses its key (beginCommit). When any of this fails, Stripe's events for it settle it the same way.
 */
export async function abandonSubscription(db: Db, stripe: StripePort, orgId: string, draftId: string, made: MadeSubscription): Promise<void> {
  if (!made.subscriptionId) return;
  await settleOrphanSubscription(db, stripe, orgId, made.subscriptionId, { org_id: orgId, subscription_draft_id: draftId }).catch(() => {});
}

/**
 * Stripe's event for a subscription made for a new contract's draft (its metadata names the draft) that has no contract: once no commit of that draft
 * is running (lockDraftCreate), none will ever use this subscription (each commit has its own key: beginCommit), so it is cancelled unless it
 * already is. Returns whether the event was such an orphan's; false for any other subscription, which goes the usual way. The shop's org is bound:
 * under row-level security an unbound read sees no contract, and a live contract's subscription would be taken for an orphan.
 */
export async function settleOrphanSubscription(db: Db, stripe: StripePort, orgId: string, subscriptionId: string | null, metadata: Record<string, string> | null | undefined): Promise<boolean> {
  const draftId = metadata?.subscription_draft_id;
  if (!subscriptionId || !draftId || metadata?.org_id !== orgId) return false;
  return withTx(db, async (tx) => {
    await lockDraftCreate(tx, orgId, draftId);
    const t = cm.subscriptionContracts;
    const [contract] = await tx.select({ id: t.id }).from(t).where(and(eq(t.orgId, orgId), eq(t.stripeSubscriptionId, subscriptionId)));
    if (contract) return false;
    const sub = await stripe.retrieveSubscription(subscriptionId, STRIPE_CLIENT_CALL);
    if (sub.status !== "canceled") await stripe.cancelSubscription(subscriptionId, `sub-orphan-${subscriptionId}-cancel`, STRIPE_CANCEL_CALL);
    return true;
  }, { orgId });
}
