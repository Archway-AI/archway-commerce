// A subscription session's order is also the start of a contract. Called from ensureOrder (src/checkout/orders.ts) in the same transaction that
// makes the order, so an order of a subscription checkout always has its contract and a redelivery of the event makes neither twice.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { allocateLegacyIds } from "../admin/catalog.ts";
import type { Tx } from "../db/client.ts";
import { checkouts, orders, sellingPlanGroups, sellingPlans, subscriptionContracts } from "../db/schema.ts";
import type { ContractLine } from "../db/schema.ts";
import { saveContractCard } from "./payment-methods.ts";
import type { StripePaymentMethodCard } from "../checkout/stripe.ts";
import type { OrderRow } from "../checkout/orders.ts";
import type { SnapshotLine } from "../checkout/start.ts";
import { sumMinor } from "../money/money.ts";
import { requireMitMethod } from "./mit-consent.ts";
import { dueAtSignupMinor, recurringShippingPlan, requestedRecurringShipping, trialDaysOf } from "./checkout.ts";
import { contractAttributesOf, recurringLineAttributesOf } from "./custom-attributes.ts";
import { currentShopSettings, parseNonRecurringLineAttributeKeys } from "../shop/settings.ts";
import { addInterval, queueContractEvent, syncContract } from "./contracts.ts";
import type { SubscriptionLike } from "./contracts.ts";

export type SubscriptionSession = {
  id: string; mode?: string | null; subscription?: string | { id: string } | null; customer?: string | { id: string } | null; invoice?: string | { id: string } | null;
  metadata?: Record<string, string> | null;
  /** The subscription as Stripe holds it now, read before the transaction: the contract takes its state in the same transaction. */
  archway_subscription?: SubscriptionLike | null;
  archway_payment_method?: StripePaymentMethodCard | null;
};

const idOf = (value: string | { id: string } | null | undefined) => (typeof value === "string" ? value : value?.id ?? null);

/** The recurring part of a checkout's lines, as the contract keeps them (stripping single-use checkout-ephemeral attributes). */
export const contractLines = (lines: SnapshotLine[], extraExcludedKeys?: readonly string[]): ContractLine[] => lines.flatMap((l) => l.sellingPlan ? [{
  variantId: l.variantId, productId: l.productId, productTitle: l.productTitle, variantTitle: l.variantTitle, sku: l.sku, quantity: l.quantity, unitMinor: l.unitMinor,
  requiresShipping: l.requiresShipping, attributes: recurringLineAttributesOf(l.attributes, extraExcludedKeys), sellingPlanId: l.sellingPlan.id, sellingPlanName: l.sellingPlan.name, sellingPlanLegacyId: l.sellingPlan.legacyId,
}] : []);

/** A recovery found the checkout's order made (the webhook made it pending): its contract takes the subscription's state, in the caller's transaction. */
export async function syncCheckoutContract(tx: Tx, orgId: string, checkoutId: string, sub: SubscriptionLike, now: Date, pm?: StripePaymentMethodCard | null) {
  const [contract] = await tx.select().from(subscriptionContracts)
    .where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.checkoutId, checkoutId))).for("update");
  // A contract cancelled here was cancelled at Stripe first: a read that is not canceled is stale, and does not reopen it (as a stale event does not).
  if (contract?.billingEngine === "stripe_billing" && contract.stripeSubscriptionId === sub.id && (contract.status !== "cancelled" || sub.status === "canceled")) {
    const synced = await syncContract(tx, orgId, contract, sub, now);
    await saveContractCard(tx, contract, synced ?? contract, now, pm);
  }
}

/**
 * The app a checkout's contract belongs to: the one app that owns the group of every plan its lines are on. A plan of the shop's, a plan gone, or plans
 * of two apps leave the contract the shop's (null), which no app may change.
 */
export async function contractAppOf(tx: Tx, orgId: string, lines: readonly ContractLine[]): Promise<string | null> {
  const planIds = [...new Set(lines.map((l) => l.sellingPlanId))];
  if (!planIds.length) return null;
  const rows = await tx.select({ appId: sellingPlanGroups.appId }).from(sellingPlans)
    .innerJoin(sellingPlanGroups, and(eq(sellingPlanGroups.orgId, sellingPlans.orgId), eq(sellingPlanGroups.id, sellingPlans.groupId)))
    .where(and(eq(sellingPlans.orgId, orgId), inArray(sellingPlans.id, planIds)));
  const owners = new Set(rows.map((r) => r.appId));
  const [only] = owners;
  return rows.length === planIds.length && owners.size === 1 && only ? only : null;
}

/** `snapshot`: the checkout's stored lines, from the checkout row ensureOrder holds locked. */
export async function attachContract(tx: Tx, orgId: string, now: Date, session: SubscriptionSession, order: OrderRow, checkoutId: string, snapshot: SnapshotLine[]) {
  const subscriptionId = idOf(session.subscription);
  if (!subscriptionId) throw new Error(`Stripe session ${session.id} is in subscription mode but names no subscription`);
  const extraExcluded = snapshot.some((l) => l.sellingPlan && l.attributes?.length)
    ? parseNonRecurringLineAttributeKeys((await currentShopSettings(tx, orgId)).subscriptions.nonRecurringLineAttributeKeys)
    : [];
  const lines = contractLines(snapshot, extraExcluded);
  const plan = snapshot.find((l) => l.sellingPlan)?.sellingPlan;
  if (!plan || !lines.length) throw new Error(`Stripe session ${session.id} is in subscription mode but its checkout ${checkoutId} has no selling plan line`);
  if (!order.customerId) throw new Error(`Stripe session ${session.id} is in subscription mode but carries no email, so a contract has no customer to belong to`);
  const trialDays = trialDaysOf(snapshot);
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const appId = await contractAppOf(tx, orgId, lines);
  if (order.paymentProvider !== "stripe" || !order.providerAccountId || !order.merchantAccountId) throw new Error("Stripe Billing requires the order's Stripe route");
  const [contract] = await tx.insert(subscriptionContracts).values({
    billingEngine: "stripe_billing", paymentProvider: order.paymentProvider, providerAccountId: order.providerAccountId, merchantAccountId: order.merchantAccountId,
    providerSubscriptionId: subscriptionId, providerCustomerId: idOf(session.customer),
    appId,
    orgId, id: randomUUIDv7(), legacyId, customerId: order.customerId, status: "active", currency: order.currency,
    taxesIncluded: order.taxesIncluded, stripeSubscriptionId: subscriptionId, stripeCustomerId: idOf(session.customer), checkoutId, originOrderId: order.id,
    billingInterval: plan.billingInterval, billingIntervalCount: plan.billingIntervalCount, deliveryInterval: plan.deliveryInterval, deliveryIntervalCount: plan.deliveryIntervalCount,
    lines, note: order.note, customAttributes: contractAttributesOf(order.attributes),
    // The shipping every cycle's invoice bills, as the session asked Stripe for it (start.ts sessionParams): what each renewal order carries.
    deliveryPriceMinor: requestedRecurringShipping(session.metadata),
    // An estimate until Stripe's customer.subscription.* event says when the period really ends. A trial's first charge is at the trial's end,
    // and until then nothing is billed: no cycle, no payment status.
    nextBillingAt: trialDays ? addInterval(now, "DAY", trialDays) : addInterval(now, plan.billingInterval, plan.billingIntervalCount),
    lastPaymentStatus: !trialDays && order.financialStatus === "paid" ? "succeeded" : null, cyclesBilled: trialDays ? 0 : 1, createdAt: now, updatedAt: now,
  }).returning();
  await tx.update(orders).set({ subscriptionContractId: contract.id, stripeInvoiceId: idOf(session.invoice) })
    .where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
  await queueContractEvent(tx, orgId, "subscription_contracts/create", contract);
  // A recovery made late: the contract is what Stripe holds now (a trial's real end, a cancellation), with the order or not at all.
  if (!session.archway_subscription) return contract;
  const synced = (await syncContract(tx, orgId, contract, session.archway_subscription, now)) ?? contract;
  await saveContractCard(tx, null, synced, now, session.archway_payment_method);
  return synced;
}

/** Called in the CIT settlement transaction after the signup order (or free setup) is verified. */
export async function attachMitContract(tx: Tx, orgId: string, orderId: string, customerPaymentMethodId: string, now: Date) {
  const [order] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId))).for("update");
  if (!order?.checkoutId || !order.customerId || order.financialStatus !== "paid" || order.status === "cancelled" || order.mitClaimId) {
    throw new Error("An MIT signup requires a settled customer order");
  }
  const { customerId, checkoutId, paymentProvider, providerAccountId, merchantAccountId } = order;
  const [checkout] = await tx.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId),
    eq(checkouts.billingEngine, "archway_mit"), eq(checkouts.mode, "subscription"), eq(checkouts.status, "completed")));
  if (!checkout || checkout.currency !== order.currency || checkout.paymentProvider !== paymentProvider ||
    checkout.providerAccountId !== providerAccountId || checkout.merchantAccountId !== merchantAccountId || paymentProvider === "stripe") {
    throw new Error("MIT signup route mismatch");
  }
  if (order.subscriptionContractId) {
    const [existing] = await tx.select().from(subscriptionContracts).where(and(eq(subscriptionContracts.orgId, orgId),
      eq(subscriptionContracts.id, order.subscriptionContractId), eq(subscriptionContracts.billingEngine, "archway_mit"),
      eq(subscriptionContracts.originOrderId, orderId)));
    if (!existing) throw new Error("Unexpected signup contract");
    return existing;
  }
  const binding = { billingEngine: "archway_mit", customerId, customerPaymentMethodId, paymentProvider, providerAccountId, merchantAccountId };
  const card = await requireMitMethod(tx, orgId, binding, now);
  const snapshot = checkout.lines as SnapshotLine[];
  const plan = snapshot.find(l => l.sellingPlan)?.sellingPlan;
  const trial = trialDaysOf(snapshot);
  if (!plan || snapshot.some(({ sellingPlan: p }) => p && ((p.trialDays ?? 0) !== trial ||
    p.billingInterval !== plan.billingInterval || p.billingIntervalCount !== plan.billingIntervalCount ||
    p.deliveryInterval !== plan.deliveryInterval || p.deliveryIntervalCount !== plan.deliveryIntervalCount))) {
    throw new Error("An MIT subscription needs one common plan schedule");
  }
  const shippingMinor = sumMinor([checkout.shippingMinor ?? 0n, checkout.taxesIncluded ? checkout.shippingTaxMinor ?? 0n : 0n]);
  const due = dueAtSignupMinor({ lines: snapshot, shippingMinor, discountMinor: checkout.discountMinor });
  if (due !== null && sumMinor([due, checkout.taxesIncluded ? 0n : order.taxMinor]) !== order.totalMinor) {
    throw new Error("The signup order does not match the trial terms");
  }
  const extraExcluded = snapshot.some((l) => l.sellingPlan && l.attributes?.length)
    ? parseNonRecurringLineAttributeKeys((await currentShopSettings(tx, orgId)).subscriptions.nonRecurringLineAttributeKeys)
    : [];
  const lines = contractLines(snapshot, extraExcluded);
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [contract] = await tx.insert(subscriptionContracts).values({
    ...binding, orgId, id: randomUUIDv7(), legacyId, appId: await contractAppOf(tx, orgId, lines),
    providerCustomerId: card.providerCustomerId, providerPaymentMethodId: card.sealedPaymentMethodId, providerPaymentMethodSyncedAt: now,
    status: "active", currency: order.currency, taxesIncluded: checkout.taxesIncluded, checkoutId, originOrderId: order.id, lines,
    billingInterval: plan.billingInterval, billingIntervalCount: plan.billingIntervalCount,
    deliveryInterval: plan.deliveryInterval, deliveryIntervalCount: plan.deliveryIntervalCount,
    note: order.note, customAttributes: contractAttributesOf(order.attributes),
    deliveryPriceMinor: recurringShippingPlan(snapshot) ? shippingMinor : 0n,
    nextBillingAt: trial ? addInterval(order.placedAt, "DAY", trial) : addInterval(order.placedAt, plan.billingInterval, plan.billingIntervalCount),
    cyclesBilled: trial ? 0 : 1, lastPaymentStatus: trial ? null : "succeeded", createdAt: now, updatedAt: now,
  }).returning();
  await tx.update(orders).set({ subscriptionContractId: contract.id }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId)));
  await queueContractEvent(tx, orgId, "subscription_contracts/create", contract);
  return contract;
}
