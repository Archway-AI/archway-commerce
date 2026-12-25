// The subscription draft flow of the Admin GraphQL API (CORE-SUB-1 phase 2): subscriptionContractUpdate opens a draft, the subscriptionDraft* mutations
// change it, and subscriptionDraftCommit writes it to the contract. Every write is a governed action (src/subscriptions/drafts.ts runs them); this file
// parses Shopify's input into the action's parameters, refuses what Archway cannot apply, and shows the draft.
//
// A draft's status (ACTIVE, PAUSED or CANCELLED) and next billing date are kept by the draft and applied by its commit through the same Stripe changes and
// events as the pause, resume, cancel and next billing date actions (subscriptions/contracts.ts planStagedChange).
//
// Refused with a userError that names the field, never dropped: a draft's payment method, billing and delivery policies (the contract
// keeps none of them as a draft could change them), and a line's pricing policy.
//
// subscriptionDraftDiscountCodeApply and subscriptionDraftDiscountRemove put a shop discount code on the contract and take it off (CORE-SUB-2 item 3,
// src/subscriptions/discounts.ts): one code at a time, for the cycles its recurringCycleLimit allows.
//
// subscriptionContractCreate opens a draft of a contract not made yet, which the same mutations edit and commit; subscriptionContractAtomicCreate does
// the three in one governed action. Both parse Shopify's input here and leave the checks against the shop's data to the action (drafts.ts).
import { and, eq } from "drizzle-orm";
import { customers, sellingPlans, subscriptionContracts, subscriptionDrafts, variants } from "../db/schema.ts";
import type { Attribute } from "../db/schema.ts";
import { isOrderOnlyKey } from "../subscriptions/custom-attributes.ts";
import { draftDiscounts } from "../subscriptions/discounts.ts";
import { WriteError } from "../admin/input.ts";
import { shippingAddressInput } from "../orders/update.ts";
import { mailingAddress } from "../orders/address.ts";
import { shownBody } from "../governance/run.ts";
import type { ActionName } from "../governance/actions.ts";
import { contractLineIds, draftCommitOf, proposedContract } from "../subscriptions/drafts.ts";
import type { DraftRow, LineInput, NewContract } from "../subscriptions/drafts.ts";
import type { ContractRow } from "../subscriptions/contracts.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseAdminGid, parseMoneyToMinor, parseTypedGid } from "./gids.ts";
import { fixedDecimal } from "../format.ts";
import { multiplyMinor } from "../money/money.ts";
import { findPriorGovRequest, runGoverned } from "./mutations.ts";
import type { GenericUserError } from "./mutations.ts";
import { paginate } from "./paging.ts";
import type { PageArgs } from "./paging.ts";
import { contractNode, discountNode, findContract, lineNode, linesConnection } from "./subscriptions.ts";

/** The SubscriptionDraftErrorCode values Archway answers with; any other code a governed run gives is shown as INVALID. */
const DRAFT_CODES = new Set([
  "INVALID", "PRESENCE", "COMMITTED", "NOT_IN_RANGE", "INVALID_LINES", "ALREADY_REMOVED", "STALE_CONTRACT", "TOO_MANY_LINES", "INVALID_NOTE_LENGTH",
  "PENDING_APPROVAL", "GOVERNANCE_DENIED",
  // A new contract (drafts.ts checkNewContract).
  "CUSTOMER_DOES_NOT_EXIST", "CUSTOMER_REDACTED", "MISSING_CUSTOMER_PAYMENT_METHOD", "CUSTOMER_MISMATCH", "DELIVERY_MUST_BE_MULTIPLE_OF_BILLING", "INVALID_BILLING_DATE",
  "CURRENCY_NOT_ENABLED", "DELIVERY_METHOD_REQUIRED",
  // A discount code (subscriptions/discounts.ts).
  "NO_ENTITLED_LINES", "TOO_MANY_DISCOUNTS",
]);
const clamp = (errors: GenericUserError[]) => errors.map((e) => ({ ...e, code: DRAFT_CODES.has(e.code) ? e.code : "INVALID" }));
const error = (field: string[] | null, message: string, code = "INVALID"): GenericUserError => ({ field, message, code });

/** Archway's limit on a contract's note. */
const NOTE_MAX = 5000;

/** A draft and its contract, read now (a payload shows the draft as the write left it). A draft of a new contract shows the contract it would make. */
async function readDraft(ctx: AdminGraphqlCtx, draftGid: string): Promise<{ draft: DraftRow; contract: ContractRow } | null> {
  const parsed = parseTypedGid(draftGid, "SubscriptionDraft");
  if (parsed?.kind !== "uuid") return null;
  const d = subscriptionDrafts;
  const [draft] = await ctx.db.select().from(d).where(and(eq(d.orgId, ctx.orgId), eq(d.id, parsed.id)));
  if (!draft) return null;
  if (draft.proposal) return { draft, contract: proposedContract(draft, draft.proposal) };
  const t = subscriptionContracts;
  const [contract] = await ctx.db.select().from(t).where(and(eq(t.orgId, ctx.orgId), eq(t.id, draft.contractId!)));
  return contract ? { draft, contract } : null;
}

/**
 * The draft as Shopify shows it: the contract as the draft would leave it, with the lines it adds and removes and the contract it came from. A draft
 * of a new contract came from none: every line is added.
 */
export function draftNode(ctx: AdminGraphqlCtx, draft: DraftRow, contract: ContractRow) {
  // A draft that holds no attributes of its own (opened before db/0789) shows the contract's.
  const proposed: ContractRow = {
    ...contract, deliveryMethod: draft.deliveryMethod ?? contract.deliveryMethod,
    lines: draft.lines, note: draft.note, deliveryPriceMinor: draft.deliveryPriceMinor, customAttributes: draft.customAttributes ?? contract.customAttributes,
    // The status and next billing date the commit sets: a cancel leaves no date (contracts.ts cancelFields).
    status: draft.contractStatus ?? contract.status,
    nextBillingAt: draft.contractStatus === "cancelled" ? null : draft.nextBillingAt ?? contract.nextBillingAt,
  };
  const had = new Set(draft.proposal ? [] : contractLineIds(contract));
  return {
    ...contractNode(ctx, proposed),
    __typename: "SubscriptionDraft",
    id: adminGid("SubscriptionDraft", draft.id),
    lines: linesConnection(ctx, proposed),
    linesAdded: linesConnection(ctx, { ...proposed, lines: draft.lines.filter((l) => !had.has(l.lineId)) }),
    linesRemoved: linesConnection(ctx, { ...proposed, lines: draft.removedLines.filter((l) => had.has(l.lineId)) }),
    discounts: async (args: PageArgs) => paginate("SubscriptionDiscount", await draftDiscounts(ctx.db, ctx.orgId, draft), (d) => d.id, args, (d) => discountNode(ctx, proposed, d)),
    originalContract: () => draft.proposal ? null : contractNode(ctx, contract),
  };
}

const lineOfDraft = (ctx: AdminGraphqlCtx, draft: DraftRow, contract: ContractRow, lineId: string, removed = false) =>
  lineNode(ctx, { ...contract, lines: removed ? draft.removedLines : draft.lines }, adminGid("SubscriptionLine", lineId));

async function governedRun(ctx: AdminGraphqlCtx, action: ActionName, params: Record<string, unknown>, field: string[]) {
  const ran = await runGoverned(ctx, action, params, { field });
  return ran.ok ? { ok: true as const, body: shownBody(ran.result) as Record<string, string | null> } : { ok: false as const, userErrors: clamp(ran.userErrors) };
}

/**
 * Caps on what a new contract's lines and delivery may hold, refused as userErrors before Stripe is asked anything.
 * Amounts: Stripe takes up to eight digits in the currency's minor unit (99999999, 999999.99 in CAD; docs.stripe.com/currencies, "Minimum and
 * maximum charge amounts"): a larger price, line total or delivery price would fail at Stripe, after the draft was written.
 * Quantity: Archway's cap on a refund line (src/orders/refund-calc.ts). Custom attributes: the cap the storefront routes keep (src/hydrogen/routes.ts).
 */
const STRIPE_MAX_MINOR = 99_999_999n;
const MAX_QUANTITY = 100_000;
const MAX_ATTRIBUTES = 50;
const MAX_ATTRIBUTE_KEY = 200;
const MAX_ATTRIBUTE_VALUE = 1000;
/** Shopify's [AttributeInput!] held to the caps above, or null with the reason pushed onto `errors`. `who` names what holds them ("A line"). */
/** `contract`: a contract's own attributes, which may not hold an order-only key (src/subscriptions/custom-attributes.ts); a line's may. */
function attributesInput(value: unknown, field: string[], who: string, errors: GenericUserError[], contract = false): Attribute[] | null {
  const attributes = (value as { key: string; value?: string | null }[]).map((a) => ({ key: a.key, value: a.value ?? "" }));
  const reserved = contract ? attributes.find((a) => isOrderOnlyKey(a.key)) : undefined;
  if (reserved) {
    errors.push(error(field, `The custom attribute key ${reserved.key} is reserved: the Shopify importer writes it on the one order it describes, and a contract cannot take it on`));
  } else if (attributes.length > MAX_ATTRIBUTES) errors.push(error(field, `${who} takes at most ${MAX_ATTRIBUTES} custom attributes`));
  else if (attributes.some((a) => a.key.length > MAX_ATTRIBUTE_KEY || a.value.length > MAX_ATTRIBUTE_VALUE)) {
    errors.push(error(field, `A custom attribute's key takes at most ${MAX_ATTRIBUTE_KEY} characters and its value at most ${MAX_ATTRIBUTE_VALUE}`));
  } else return attributes;
  return null;
}
const overStripe = (what: string, currency: string) =>
  `${what} must be at most ${fixedDecimal(STRIPE_MAX_MINOR, currency)} ${currency} (Stripe takes amounts of up to eight digits)`;

/** Shopify's SubscriptionLineInput or SubscriptionLineUpdateInput as a draft edit's line, or the userErrors that refuse it. */
async function lineInput(ctx: AdminGraphqlCtx, input: Record<string, any>, currency: string): Promise<{ line: LineInput; errors: GenericUserError[] }> {
  const errors: GenericUserError[] = [];
  const line: LineInput = {};
  if (input.productVariantId != null) {
    const parsed = parseTypedGid(input.productVariantId, "ProductVariant");
    const [row] = parsed?.kind === "legacy"
      ? await ctx.db.select({ id: variants.id }).from(variants).where(and(eq(variants.orgId, ctx.orgId), eq(variants.legacyId, parsed.legacyId))) : [];
    if (row) line.variantId = row.id;
    else errors.push(error(["input", "productVariantId"], "Product variant does not exist"));
  }
  if (input.quantity != null) {
    if (Number.isInteger(input.quantity) && input.quantity > MAX_QUANTITY) errors.push(error(["input", "quantity"], `Quantity must be from 1 to ${MAX_QUANTITY}`, "NOT_IN_RANGE"));
    else if (Number.isInteger(input.quantity) && input.quantity >= 1) line.quantity = input.quantity;
    else errors.push(error(["input", "quantity"], "Quantity must be 1 or more", "NOT_IN_RANGE"));
  }
  if (input.currentPrice != null) {
    const minor = parseMoneyToMinor(input.currentPrice, currency);
    if (minor === null) errors.push(error(["input", "currentPrice"], `Price is not an amount in ${currency}`));
    else if (minor < 0n) errors.push(error(["input", "currentPrice"], "Price must not be negative", "NOT_IN_RANGE"));
    else if (minor > STRIPE_MAX_MINOR) errors.push(error(["input", "currentPrice"], overStripe("Price", currency), "NOT_IN_RANGE"));
    else line.unitMinor = minor.toString();
  }
  if (input.sellingPlanId != null) {
    const parsed = parseTypedGid(input.sellingPlanId, "SellingPlan");
    const [row] = parsed?.kind === "legacy"
      ? await ctx.db.select({ id: sellingPlans.id }).from(sellingPlans).where(and(eq(sellingPlans.orgId, ctx.orgId), eq(sellingPlans.legacyId, parsed.legacyId))) : [];
    if (row) line.sellingPlanId = row.id;
    else errors.push(error(["input", "sellingPlanId"], "Selling plan does not exist"));
  }
  if (input.sellingPlanName != null) line.sellingPlanName = String(input.sellingPlanName);
  if (input.customAttributes != null) {
    const attributes = attributesInput(input.customAttributes, ["input", "customAttributes"], "A line", errors);
    if (attributes) line.attributes = attributes;
  }
  if (input.pricingPolicy != null) errors.push(error(["input", "pricingPolicy"], "Pricing policies are not supported: a line bills the price it is given"));
  return { line, errors };
}

/** The draft fields Archway cannot apply on commit, and why. */
const UNSUPPORTED_DRAFT_FIELDS: Record<string, string> = {
  paymentMethodId: "A contract is paid with its Stripe customer's default card; a draft cannot change it",
  billingPolicy: "The billing policy is the Stripe subscription's schedule; a draft cannot change it",
  deliveryPolicy: "The delivery policy follows the billing schedule; a draft cannot change it",
};

/** The SubscriptionContractSubscriptionStatus values a draft can set; a contract is never EXPIRED or FAILED by a person. */
const DRAFT_STATUSES: Record<string, "active" | "paused" | "cancelled"> = { ACTIVE: "active", PAUSED: "paused", CANCELLED: "cancelled" };

type Payload = Record<string, unknown> & { userErrors: GenericUserError[] };

const POLICY_EXTRAS = "A contract runs until it is cancelled: minimum and maximum cycles and anchors are not supported";

type DeliveryInput = {
  shipping?: { address?: Record<string, unknown> | null; shippingOption?: Record<string, string | null> | null } | null;
  localDelivery?: unknown;
  pickup?: unknown;
};

function shippingInput(method: DeliveryInput | null, field: string[], errors: GenericUserError[], mode: "create" | "edit") {
  if (method?.localDelivery != null || method?.pickup != null || (!method?.shipping && mode === "edit")) {
    errors.push(error(field, "Only shipping is supported as a subscription contract's delivery method"));
    return null;
  }
  const shipping = method?.shipping;
  const option = shipping?.shippingOption;
  if (option?.code != null || option?.description != null || option?.carrierServiceId != null) {
    errors.push(error([...field, "shipping", "shippingOption"], "A shipping option is kept by its title only"));
  }
  if (mode === "create") {
    const address = mailingAddress(shipping?.address);
    return address ? { address, title: option?.title ?? option?.presentmentTitle ?? null } : null;
  }
  // Replacing a destination uses the same validation as a staff edit of an order's shipping address.
  const path = [...field, "shipping", "address"];
  if (!mailingAddress(shipping?.address)) {
    errors.push(error(path, "A shipping address is required"));
    return null;
  }
  try {
    return { address: shippingAddressInput(shipping?.address), title: option?.title?.trim() || null };
  } catch (err) {
    if (!(err instanceof WriteError)) throw err;
    if (err.userErrors?.length) {
      for (const e of err.userErrors) errors.push(error([...path, ...(e.field?.slice(1) ?? [])], e.message));
    } else errors.push(error(path, err.message));
    return null;
  }
}

/**
 * Shopify's SubscriptionContractCreateInput as a new contract, or the userErrors that refuse it before any action runs: an unknown customer, the
 * fields Archway cannot keep, a missing billing policy, and amounts that are not amounts. The checks against the shop's data are the action's.
 */
async function newContractInput(ctx: AdminGraphqlCtx, input: Record<string, any>): Promise<{ contract?: NewContract; errors: GenericUserError[] }> {
  const parsed = parseTypedGid(input.customerId, "Customer");
  const [customer] = parsed?.kind === "legacy"
    ? await ctx.db.select({ id: customers.id }).from(customers).where(and(eq(customers.orgId, ctx.orgId), eq(customers.legacyId, parsed.legacyId))) : [];
  if (!customer) return { errors: [error(["input", "customerId"], "Customer does not exist", "CUSTOMER_DOES_NOT_EXIST")] };
  const c = (input.contract ?? {}) as Record<string, any>;
  const at = (...path: string[]) => ["input", "contract", ...path];
  const errors: GenericUserError[] = [];
  if (c.status != null && c.status !== "ACTIVE") errors.push(error(at("status"), "A new subscription contract starts active"));
  const customAttributes = c.customAttributes != null ? attributesInput(c.customAttributes, at("customAttributes"), "A contract", errors, true) : [];
  if (c.nextBillingDate != null && new Date(c.nextBillingDate).getTime() !== new Date(input.nextBillingDate).getTime()) {
    errors.push(error(at("nextBillingDate"), "The contract's next billing date is the input's nextBillingDate"));
  }
  const billing = c.billingPolicy as { interval: string; intervalCount: number; minCycles?: number | null; maxCycles?: number | null; anchors?: unknown[] | null } | null | undefined;
  if (!billing) errors.push(error(at("billingPolicy"), "A new subscription contract needs a billing policy", "PRESENCE"));
  else if (billing.minCycles != null || billing.maxCycles != null || billing.anchors?.length) errors.push(error(at("billingPolicy"), POLICY_EXTRAS));
  // A delivery policy left out is the billing policy, the only one Archway ships on.
  const delivery = (c.deliveryPolicy ?? billing) as { interval: string; intervalCount: number; anchors?: unknown[] | null } | null | undefined;
  if (c.deliveryPolicy?.anchors?.length) errors.push(error(at("deliveryPolicy"), POLICY_EXTRAS));
  const deliveryMethod = shippingInput(c.deliveryMethod, at("deliveryMethod"), errors, "create");
  let paymentMethodId: string | null = null;
  if (c.paymentMethodId != null) {
    const card = parseTypedGid(c.paymentMethodId, "CustomerPaymentMethod");
    if (card?.kind === "uuid") paymentMethodId = card.id;
    else errors.push(error(at("paymentMethodId"), "Customer payment method does not exist", "MISSING_CUSTOMER_PAYMENT_METHOD"));
  }
  const currency = String(input.currencyCode);
  const deliveryPriceMinor = parseMoneyToMinor(c.deliveryPrice ?? "0", currency);
  if (deliveryPriceMinor === null) errors.push(error(at("deliveryPrice"), `Delivery price is not an amount in ${currency}`));
  else if (deliveryPriceMinor < 0n) errors.push(error(at("deliveryPrice"), "Delivery price must not be negative", "NOT_IN_RANGE"));
  else if (deliveryPriceMinor > STRIPE_MAX_MINOR) errors.push(error(at("deliveryPrice"), overStripe("Delivery price", currency), "NOT_IN_RANGE"));
  if (typeof c.note === "string" && c.note.length > NOTE_MAX) errors.push(error(at("note"), `Note is longer than ${NOTE_MAX} characters`, "INVALID_NOTE_LENGTH"));
  if (errors.length || !billing || !delivery) return { errors };
  return {
    errors,
    contract: {
      customerId: customer.id, currency, nextBillingAt: String(input.nextBillingDate), paymentMethodId,
      billingInterval: billing.interval as NewContract["billingInterval"], billingIntervalCount: billing.intervalCount,
      deliveryInterval: delivery.interval as NewContract["deliveryInterval"], deliveryIntervalCount: delivery.intervalCount,
      deliveryMethod,
      note: c.note ?? null, deliveryPriceMinor: deliveryPriceMinor!.toString(), customAttributes: customAttributes ?? [],
    },
  };
}

/** A field of an atomic create's line: Shopify's input nests it as `lines[i].line`. */
const lineField = (i: number, field: string[] | null) => ["input", "lines", String(i), "line", ...(field ?? []).filter((f) => f !== "input")];
const refused = (userErrors: GenericUserError[], extra: Record<string, unknown> = {}): Payload => ({ draft: null, ...extra, userErrors });

/** The draft a mutation names, or the userErrors that refuse it (a committed draft takes no edit). */
async function openDraftOf(ctx: AdminGraphqlCtx, draftId: string) {
  const found = await readDraft(ctx, draftId);
  if (!found) return { errors: [error(["draftId"], "Subscription draft does not exist")] };
  if (found.draft.status === "committed") return { errors: [error(["draftId"], "This draft is already committed", "COMMITTED")] };
  return { found, errors: [] as GenericUserError[] };
}

/** Runs one draft edit and answers with the draft as it now is, and the line the edit touched (`lineKey`: the payload field). */
async function edit(ctx: AdminGraphqlCtx, draftId: string, op: string, body: Record<string, unknown>, field: string[], lineKey?: string): Promise<Payload> {
  const parsed = parseTypedGid(draftId, "SubscriptionDraft");
  const ran = await governedRun(ctx, "cm.subscription.draft_edit", { draftId: parsed?.kind === "uuid" ? parsed.id : draftId, op, body }, field);
  const extra = lineKey ? { [lineKey]: null } : {};
  if (!ran.ok) return refused(ran.userErrors, extra);
  const now = (await readDraft(ctx, draftId))!;
  const lineId = ran.body.lineId;
  return {
    draft: draftNode(ctx, now.draft, now.contract),
    ...(lineKey && lineId ? { [lineKey]: await lineOfDraft(ctx, now.draft, now.contract, lineId, op === "line_remove") } : extra),
    userErrors: [],
  };
}

const lineIdOf = (lineGid: string) => {
  const parsed = parseTypedGid(lineGid, "SubscriptionLine");
  return parsed ? (parsed.kind === "uuid" ? parsed.id : String(parsed.legacyId)) : null;
};

const canReadDraft = (ctx: AdminGraphqlCtx, draft: DraftRow, contract: ContractRow): boolean =>
  !ctx.credential.app || (draft.appId === ctx.credential.app.appId && (draft.proposal !== null || contract.appId === ctx.credential.app.appId));

export const subscriptionDraftQueryResolvers: Record<string, (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown> = {
  subscriptionDraft: async (_p, { id }: { id: string }, ctx) => {
    const found = await readDraft(ctx, id);
    return found && canReadDraft(ctx, found.draft, found.contract) ? draftNode(ctx, found.draft, found.contract) : null;
  },
};

export const subscriptionDraftMutationResolvers: Record<string, (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown> = {
  subscriptionContractCreate: async (_p, { input }: { input: Record<string, any> }, ctx) => {
    const { contract, errors } = await newContractInput(ctx, input);
    if (!contract) return refused(errors);
    const ran = await governedRun(ctx, "cm.subscription.create", { body: { contract } }, ["input"]);
    if (!ran.ok) return refused(ran.userErrors);
    const found = (await readDraft(ctx, adminGid("SubscriptionDraft", ran.body.draftId!)))!;
    return { draft: draftNode(ctx, found.draft, found.contract), userErrors: [] };
  },

  // The draft, its lines and its commit in one action. Discounts are not carried yet (CORE-SUB-2 item 3): a code or a line discount is refused.
  subscriptionContractAtomicCreate: async (_p, { input }: { input: Record<string, any> }, ctx) => {
    const none = (userErrors: GenericUserError[]) => ({ contract: null, userErrors });
    const { contract, errors } = await newContractInput(ctx, input);
    if (!contract) return none(errors);
    const atomic = (input.lines ?? []) as { line: Record<string, any>; discounts?: unknown[] | null }[];
    if (input.discountCodes?.length) errors.push(error(["input", "discountCodes"], "Discount codes on a new subscription contract are not supported yet"));
    if (!atomic.length) errors.push(error(["input", "lines"], "A subscription contract needs at least one line", "INVALID_LINES"));
    const lines: LineInput[] = [];
    for (const [i, { line, discounts }] of atomic.entries()) {
      if (discounts?.length) errors.push(error(["input", "lines", String(i), "discounts"], "Line discounts on a new subscription contract are not supported yet"));
      const parsed = await lineInput(ctx, line, contract.currency);
      errors.push(...parsed.errors.map((e) => ({ ...e, field: lineField(i, e.field) })));
      const { quantity, unitMinor } = parsed.line;
      if (quantity !== undefined && unitMinor !== undefined && multiplyMinor(BigInt(unitMinor), BigInt(quantity)) > STRIPE_MAX_MINOR) {
        errors.push(error(lineField(i, null), overStripe("A line's price times its quantity", contract.currency), "NOT_IN_RANGE"));
      }
      lines.push(parsed.line);
    }
    if (errors.length) return none(errors);
    const ran = await governedRun(ctx, "cm.subscription.atomic_create", { body: { contract, lines } }, ["input"]);
    if (!ran.ok) return none(ran.userErrors);
    const t = subscriptionContracts;
    const [row] = await ctx.db.select().from(t).where(and(eq(t.orgId, ctx.orgId), eq(t.id, ran.body.contractId!)));
    return { contract: contractNode(ctx, row), userErrors: [] };
  },

  subscriptionContractUpdate: async (_p, { contractId }: { contractId: string }, ctx) => {
    const contract = await findContract(ctx, contractId);
    if (!contract) return refused([error(["contractId"], "Subscription contract does not exist")]);
    const ran = await governedRun(ctx, "cm.subscription.draft_open", { contractId: contract.id }, ["contractId"]);
    if (!ran.ok) return refused(ran.userErrors);
    const found = (await readDraft(ctx, adminGid("SubscriptionDraft", ran.body.draftId!)))!;
    return { draft: draftNode(ctx, found.draft, found.contract), userErrors: [] };
  },

  subscriptionDraftUpdate: async (_p, { draftId, input }: { draftId: string; input: Record<string, any> }, ctx) => {
    const { found, errors } = await openDraftOf(ctx, draftId);
    if (!found) return refused(errors);
    for (const [key, why] of Object.entries(UNSUPPORTED_DRAFT_FIELDS)) if (input[key] != null) errors.push(error(["input", key], why));
    const body: Record<string, unknown> = {};
    if (input.deliveryMethod !== undefined) {
      const method = shippingInput(input.deliveryMethod, ["input", "deliveryMethod"], errors, "edit");
      if (method) body.deliveryMethod = method;
    }
    if (input.note !== undefined) {
      if (typeof input.note === "string" && input.note.length > NOTE_MAX) errors.push(error(["input", "note"], `Note is longer than ${NOTE_MAX} characters`, "INVALID_NOTE_LENGTH"));
      else body.note = input.note;
    }
    if (input.deliveryPrice != null) {
      const minor = parseMoneyToMinor(input.deliveryPrice, found.contract.currency.trim());
      if (minor === null) errors.push(error(["input", "deliveryPrice"], `Delivery price is not an amount in ${found.contract.currency.trim()}`));
      else if (minor < 0n) errors.push(error(["input", "deliveryPrice"], "Delivery price must not be negative", "NOT_IN_RANGE"));
      else body.deliveryPriceMinor = minor.toString();
    }
    // The contract's status and next billing date, which the commit sets through the pause, resume, cancel and next billing date changes
    // (subscriptions/contracts.ts planStagedChange). Their rules are the draft's (drafts.ts editDraft), which sees the contract.
    if (input.status != null) {
      const status = DRAFT_STATUSES[input.status as string];
      if (status) body.contractStatus = status;
      else errors.push(error(["input", "status"], "A draft can set a contract's status to ACTIVE, PAUSED or CANCELLED"));
    }
    if (input.nextBillingDate != null) {
      const at = new Date(input.nextBillingDate);
      if (Number.isNaN(at.getTime())) errors.push(error(["input", "nextBillingDate"], "The next billing date is not a date"));
      else body.nextBillingAt = at.toISOString();
    }
    // Each renewal order's attributes (its note_attributes), as Shopify's SubscriptionDraftInput.customAttributes sets them: the list replaces the draft's.
    if (input.customAttributes != null) {
      const attributes = attributesInput(input.customAttributes, ["input", "customAttributes"], "A contract", errors, true);
      if (attributes) body.customAttributes = attributes;
    }
    if (errors.length) return refused(errors);
    return edit(ctx, draftId, "update", body, ["input"]);
  },

  subscriptionDraftLineAdd: async (_p, { draftId, input }: { draftId: string; input: Record<string, any> }, ctx) => {
    const { found, errors } = await openDraftOf(ctx, draftId);
    if (!found) return refused(errors, { lineAdded: null });
    const { line, errors: lineErrors } = await lineInput(ctx, input, found.contract.currency.trim());
    // The three fields SubscriptionLineInput requires: a null in one of them is refused by GraphQL before here, an invalid value above.
    if (lineErrors.length) return refused(lineErrors, { lineAdded: null });
    return edit(ctx, draftId, "line_add", { line }, ["input"], "lineAdded");
  },

  subscriptionDraftLineUpdate: async (_p, { draftId, lineId, input }: { draftId: string; lineId: string; input: Record<string, any> }, ctx) => {
    const { found, errors } = await openDraftOf(ctx, draftId);
    if (!found) return refused(errors, { lineUpdated: null });
    const id = lineIdOf(lineId);
    if (!id) return refused([error(["lineId"], "Subscription line does not exist on this draft")], { lineUpdated: null });
    const { line, errors: lineErrors } = await lineInput(ctx, input, found.contract.currency.trim());
    if (lineErrors.length) return refused(lineErrors, { lineUpdated: null });
    return edit(ctx, draftId, "line_update", { lineId: id, line }, ["lineId"], "lineUpdated");
  },

  subscriptionDraftLineRemove: async (_p, { draftId, lineId }: { draftId: string; lineId: string }, ctx) => {
    const { found, errors } = await openDraftOf(ctx, draftId);
    if (!found) return refused(errors, { lineRemoved: null, discountsUpdated: null });
    const id = lineIdOf(lineId);
    if (!id) return refused([error(["lineId"], "Subscription line does not exist on this draft")], { lineRemoved: null, discountsUpdated: null });
    // A discount's share of each line is worked out again at the commit (discounts.ts planDraftDiscounts): a removal updates none here.
    const out = await edit(ctx, draftId, "line_remove", { lineId: id }, ["lineId"], "lineRemoved");
    return { ...out, discountsUpdated: out.userErrors.length ? null : [] };
  },

  subscriptionDraftCommit: async (_p, { draftId }: { draftId: string }, ctx) => {
    const parsed = parseTypedGid(draftId, "SubscriptionDraft");
    if (parsed?.kind !== "uuid") return { contract: null, userErrors: [error(["draftId"], "Subscription draft does not exist")] };
    const found = await readDraft(ctx, draftId);
    if (!found) return { contract: null, userErrors: [error(["draftId"], "Subscription draft does not exist")] };
    // What is asked for is the draft as it is now (subscriptions/drafts.ts DraftCommit). A retry with the same Idempotency-Key asks for what it first asked.
    const prior = await findPriorGovRequest(ctx, "cm.subscription.draft_commit");
    const ran = await governedRun(ctx, "cm.subscription.draft_commit", prior?.draftId === parsed.id ? prior : await draftCommitOf(ctx.db, found.draft), ["draftId"]);
    if (!ran.ok) return { contract: null, userErrors: ran.userErrors };
    const t = subscriptionContracts;
    const [row] = await ctx.db.select().from(t).where(and(eq(t.orgId, ctx.orgId), eq(t.id, ran.body.contractId!)));
    return { contract: contractNode(ctx, row), userErrors: [] };
  },

  // The code is checked by the action, against the shop's data and the draft's lines (discounts.ts applyDiscountCode).
  subscriptionDraftDiscountCodeApply: async (_p, { draftId, redeemCode }: { draftId: string; redeemCode: string }, ctx) => {
    const { found, errors } = await openDraftOf(ctx, draftId);
    if (!found) return refused(errors, { appliedDiscount: null });
    const parsed = parseTypedGid(draftId, "SubscriptionDraft")!;
    const ran = await governedRun(ctx, "cm.subscription.draft_edit", { draftId: parsed.kind === "uuid" ? parsed.id : draftId, op: "discount_apply", body: { code: redeemCode } }, ["redeemCode"]);
    if (!ran.ok) return refused(ran.userErrors, { appliedDiscount: null });
    const now = (await readDraft(ctx, draftId))!;
    const applied = (await draftDiscounts(ctx.db, ctx.orgId, now.draft)).find((d) => d.id === ran.body.discountId)!;
    return { draft: draftNode(ctx, now.draft, now.contract), appliedDiscount: discountNode(ctx, now.contract, applied), userErrors: [] };
  },

  // A code the draft applied goes at once; a discount the contract has goes at the commit.
  subscriptionDraftDiscountRemove: async (_p, { draftId, discountId }: { draftId: string; discountId: string }, ctx) => {
    const { found, errors } = await openDraftOf(ctx, draftId);
    if (!found) return refused(errors, { discountRemoved: null });
    const parsed = parseAdminGid(discountId);
    const id = parsed && (parsed.type === "SubscriptionManualDiscount" || parsed.type === "SubscriptionAppliedCodeDiscount") ? parsed.id : null;
    const shown = (await draftDiscounts(ctx.db, ctx.orgId, found.draft)).find((d) => d.id === id);
    if (!shown) return refused([error(["discountId"], "This draft has no discount with this id")], { discountRemoved: null });
    const ran = await governedRun(ctx, "cm.subscription.draft_edit", { draftId: found.draft.id, op: "discount_remove", body: { discountId: shown.id } }, ["discountId"]);
    if (!ran.ok) return refused(ran.userErrors, { discountRemoved: null });
    const now = (await readDraft(ctx, draftId))!;
    return { draft: draftNode(ctx, now.draft, now.contract), discountRemoved: discountNode(ctx, found.contract, shown), userErrors: [] };
  },
};
