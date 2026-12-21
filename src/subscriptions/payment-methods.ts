// A subscriber's saved cards (CORE-SUB-1 phase 1b): Shopify's CustomerPaymentMethod with a CustomerCreditCard instrument, kept from Stripe's
// payment_method.attached, .updated and .detached events (src/webhooks/stripe.ts). A card belongs to the shop when its Stripe customer is the Stripe
// customer of one of the shop's subscription contracts; the Archway customer is that contract's. Only the card's summary is kept (brand, last four
// digits, expiry, the name on it): never the fingerprint or anything else Stripe sends. Each change queues its payment method event in the same transaction:
// customer_payment_methods/create on the first save, /update when the summary changed, /revoke when Stripe detached the card. An event that changes
// nothing queues nothing. When the first save also makes a checkout contract's default readable, the app gets a contract refresh.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { queueContractEvent, type ContractRow } from "./contracts.ts";
import type { EventCtx } from "../checkout/orders.ts";
import type { StripeEvent, StripePaymentMethodCard, StripePort } from "../checkout/stripe.ts";
import type { Db, Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { customerPaymentMethods, customers, outbox, paymentAccounts, paymentMerchantAccounts, subscriptionContracts } from "../db/schema.ts";
import { logger } from "../ops/log.ts";
import { WriteError } from "../admin/input.ts";
import type { Route } from "../payments/port.ts";
import { proposalReferences, sealSecret } from "../shop/secrets.ts";
import { requireActiveCustomer, requireCurrentCard, requireMitConsent, sealVaultRef } from "./mit-consent.ts";
import { gid } from "../format.ts";

export type PaymentMethodRow = typeof customerPaymentMethods.$inferSelect;

/** The fields of Stripe's PaymentMethod this reads. */
type PaymentMethodLike = {
  id: string; type: string; customer?: string | { id: string } | null;
  card?: { brand: string; last4: string; exp_month: number; exp_year: number } | null;
  billing_details?: { name?: string | null } | null;
};
type PaymentMethodEvent = { type: string; data: { object: PaymentMethodLike; previous_attributes?: { customer?: string | { id: string } | null } } };

export const PAYMENT_METHOD_EVENTS = ["payment_method.attached", "payment_method.updated", "payment_method.detached"] as const;

/**
 * Where a payment method event names its Stripe customer: `data.object.customer`, or for a detached card `data.previous_attributes.customer`. Stripe
 * sends it as the id or as the expanded customer, whose id is the one that counts. The first of these paths that holds a string is the customer.
 * One table for both readers, so the shop's ownership check (below) and erasure's card-event match (src/customer/privacy.ts) take the same shapes.
 */
const customerPaths = (at: "object" | "previous_attributes") => [["data", at, "customer"], ["data", at, "customer", "id"]];

/** The Stripe customer a payment method event names at `at`, or null. */
function stripeCustomerOf(event: unknown, at: "object" | "previous_attributes"): string | null {
  for (const path of customerPaths(at)) {
    const value = path.reduce<unknown>((v, key) => (v && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined), event);
    if (typeof value === "string") return value;
  }
  return null;
}

/** stripeCustomerOf, read in SQL from a stored event's `payload`. A detached card's check reads `previous_attributes`, every other event's `object`. */
export const stripeCustomerOfPayload = (payload: SQL, at: "object" | "previous_attributes"): SQL => sql`coalesce(${sql.join(customerPaths(at)
  .map((path) => sql`case when jsonb_typeof(${payload} #> ${`{${path.join(",")}}`}::text[]) = 'string' then ${payload} #>> ${`{${path.join(",")}}`}::text[] end`), sql`, `)})`;

/** Stripe's card brand as Shopify names it (CustomerCreditCard.brand). A brand not listed keeps Stripe's word. */
const BRANDS: Record<string, string> = {
  visa: "Visa", mastercard: "Mastercard", amex: "American Express", discover: "Discover", jcb: "JCB", diners: "Diners Club", unionpay: "UnionPay",
};

/** The Archway customer of a Stripe customer: the customer of the shop's first contract that Stripe customer pays for, or null. */
async function contractCustomer(db: Db | Tx, orgId: string, stripeCustomerId: string): Promise<string | null> {
  const c = subscriptionContracts;
  const [row] = await db.select({ customerId: c.customerId }).from(c).where(and(eq(c.orgId, orgId), eq(c.billingEngine, "stripe_billing"), eq(c.stripeCustomerId, stripeCustomerId))).orderBy(asc(c.legacyId)).limit(1);
  return row?.customerId ?? null;
}

const savedCard = async (db: Db | Tx, orgId: string, stripePaymentMethodId: string) =>
  (await db.select({ id: customerPaymentMethods.id }).from(customerPaymentMethods)
    .where(and(eq(customerPaymentMethods.orgId, orgId), eq(customerPaymentMethods.stripePaymentMethodId, stripePaymentMethodId))))[0];

/** paymentMethodStranger, bound to the org it acts for (db/org-scope.ts). */
export function paymentMethodStranger(db: Db, orgId: string, event: StripeEvent): Promise<string | null> {
  return withOrg(orgId, () => paymentMethodStrangerOnce(db, orgId, event));
}

/** Why a payment_method event is not this shop's, or null when it may be. Stripe sends a detached method with no customer; the one it had is in previous_attributes. */
async function paymentMethodStrangerOnce(db: Db, orgId: string, event: StripeEvent): Promise<string | null> {
  const pm = (event as unknown as PaymentMethodEvent).data.object;
  if (event.type === "payment_method.detached") {
    const before = stripeCustomerOf(event, "previous_attributes");
    return (await savedCard(db, orgId, pm.id)) || (before && await contractCustomer(db, orgId, before)) ? null : "its payment method is not a card this shop saved";
  }
  if (pm.type !== "card" || !pm.card) return "its payment method is not a card";
  const customer = stripeCustomerOf(event, "object");
  return customer && await contractCustomer(db, orgId, customer) ? null : "its Stripe customer has no subscription contract in this shop";
}

/** One outbox event for a saved card. The body is rendered at delivery from the row (src/events/shopify/accounts.ts); the row carries no personal data. */
async function queue(tx: Tx, orgId: string, topic: "customer_payment_methods/create" | "customer_payment_methods/update" | "customer_payment_methods/revoke", row: PaymentMethodRow) {
  const [customer] = await tx.select({ legacyId: customers.legacyId }).from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, row.customerId)));
  await tx.insert(outbox).values({
    orgId, id: randomUUIDv7(), topic,
    payload: { id: row.id, admin_graphql_api_id: gid("CustomerPaymentMethod", row.id), customer_id: Number(customer.legacyId), admin_graphql_api_customer_id: gid("Customer", customer.legacyId) },
  });
}

/** Optional Stripe enrichment. Keep the answer in memory only, separate from the provider receipt. */
export async function readSavedCard(stripe: StripePort, orgId: string, method: string | { id: string } | null | undefined) {
  const id = typeof method === "string" ? method : method?.id;
  if (!id || !stripe.retrievePaymentMethod) return null;
  try {
    const pm = await stripe.retrievePaymentMethod(id, { timeoutMs: 2_000, retries: 0 });
    return pm?.id === id ? pm : null;
  } catch {
    logger.warn("stripe.payment_method.read_failed", { orgId, paymentMethodId: id });
    return null;
  }
}

/** A new contract or a lifecycle revision already has its own event in this transaction. */
export async function saveContractCard(tx: Tx, before: ContractRow | null, contract: ContractRow, now: Date, pm?: StripePaymentMethodCard | null) {
  const { orgId, customerId, stripeCustomerId, stripePaymentMethodId } = contract;
  if (contract.billingEngine !== "stripe_billing" || !stripeCustomerId || !stripePaymentMethodId) return;
  const announced = !before || before.version !== contract.version;
  if (pm?.id === stripePaymentMethodId && pm.customer === stripeCustomerId) {
    // A subscription read may fill a missing card, never change a summary or store personal billing details.
    const inserted = await saveCard(tx, orgId, now, customerId, stripeCustomerId, { id: pm.id, type: pm.type, card: pm.card }, false);
    if (inserted) await notifyCardAvailable(tx, inserted, announced ? contract.id : undefined);
    if (inserted || announced) return; // saveCard already serialized with any attachment.
  }
  if (!contract.appId || !contract.originOrderId || contract.status !== "active") return;
  if (!announced && before.stripePaymentMethodId) return;
  // An attachment may have checked for this default before our change was visible.
  // Even an existing lifecycle announcement must wait for that card to commit.
  const card = await lockPaymentMethod(tx, orgId, stripePaymentMethodId);
  if (!announced && card && !card.revokedAt && card.customerId === customerId && card.stripeCustomerId === stripeCustomerId) {
    await queueContractEvent(tx, orgId, "subscription_contracts/update", contract);
  }
}

async function lockPaymentMethod(tx: Tx, orgId: string, id: string) {
  const t = customerPaymentMethods;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`payment-method:${orgId}:${id}`}, 0))`);
  const [row] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.stripePaymentMethodId, id)));
  return row;
}

/** Notify apps when a previously missing default becomes readable. The card has its own clock:
 * changing the lifecycle version or updatedAt here would invalidate drafts or hide late invoices.
 * Match the same owner and Stripe identities as SubscriptionContract.customerPaymentMethod.
 * Read without row locks: contract writers take the contract lock before the payment method lock. */
async function notifyCardAvailable(tx: Tx, card: PaymentMethodRow, announcedId?: string) {
  if (!card.stripeCustomerId || !card.stripePaymentMethodId) return;
  const c = subscriptionContracts;
  const contracts = await tx.select().from(c).where(and(
    eq(c.orgId, card.orgId), eq(c.billingEngine, "stripe_billing"), eq(c.customerId, card.customerId), eq(c.stripeCustomerId, card.stripeCustomerId),
    eq(c.stripePaymentMethodId, card.stripePaymentMethodId), eq(c.status, "active"), isNotNull(c.appId), isNotNull(c.originOrderId),
    announcedId ? ne(c.id, announcedId) : undefined,
  ));
  for (const contract of contracts) await queueContractEvent(tx, card.orgId, "subscription_contracts/update", contract);
}

export async function applyPaymentMethodEvent(tx: Tx, ctx: EventCtx, event: StripeEvent): Promise<void> {
  const { orgId, now } = ctx;
  const pm = (event as unknown as PaymentMethodEvent).data.object;
  if (event.type === "payment_method.detached") {
    const row = await lockPaymentMethod(tx, orgId, pm.id);
    const before = stripeCustomerOf(event, "previous_attributes");
    if (!row || row.revokedAt || late(row, now) || (before && before !== row.stripeCustomerId)) return;
    await revokePaymentMethod(tx, orgId, row.id, now);
    return;
  }
  const stripeCustomerId = stripeCustomerOf(event, "object");
  if (pm.type !== "card" || !pm.card || !stripeCustomerId) return;
  const customerId = await contractCustomer(tx, orgId, stripeCustomerId);
  if (!customerId) return;
  const inserted = await saveCard(tx, orgId, now, customerId, stripeCustomerId, pm, true);
  if (inserted) await notifyCardAvailable(tx, inserted);
}

const late = (row: PaymentMethodRow, now: Date) => Math.floor(now.getTime() / 1000) < Math.floor(row.updatedAt.getTime() / 1000);

async function saveCard(tx: Tx, orgId: string, now: Date, customerId: string, stripeCustomerId: string, pm: PaymentMethodLike, allowUpdate: boolean) {
  if (pm.type !== "card" || !pm.card) return;
  const t = customerPaymentMethods;
  const row = await lockPaymentMethod(tx, orgId, pm.id);
  if (row && (!allowUpdate || row.revokedAt || late(row, now) || row.customerId !== customerId || row.stripeCustomerId !== stripeCustomerId)) return;
  const card = {
    customerId, stripeCustomerId, brand: BRANDS[pm.card.brand] ?? pm.card.brand, last4: pm.card.last4, expMonth: pm.card.exp_month, expYear: pm.card.exp_year,
    cardholderName: pm.billing_details?.name ?? null,
  };
  if (!row) {
    const [saved] = await tx.insert(t).values({ orgId, id: randomUUIDv7(), stripePaymentMethodId: pm.id, ...card, createdAt: now, updatedAt: now }).returning();
    await queue(tx, orgId, "customer_payment_methods/create", saved);
    return saved;
  }
  if ((Object.keys(card) as (keyof typeof card)[]).every((k) => row[k] === card[k])) return;
  const [changed] = await tx.update(t).set({ ...card, updatedAt: now, version: sql`${t.version} + 1` }).where(and(eq(t.orgId, orgId), eq(t.id, row.id))).returning();
  await queue(tx, orgId, "customer_payment_methods/update", changed);
}

export async function revokePaymentMethod(tx: Tx, orgId: string, methodId: string, revokedAt: Date) {
  const t = customerPaymentMethods;
  const [row] = await tx.update(t).set({
    mitEligible: false, revokedAt, revokedReason: "MANUALLY_REVOKED", updatedAt: revokedAt, version: sql`${t.version} + 1`,
  }).where(and(eq(t.orgId, orgId), eq(t.id, methodId), isNull(t.revokedAt))).returning();
  if (row) await queue(tx, orgId, "customer_payment_methods/revoke", row);
}

type VerifiedCard = {
  customerId: string; consentId: string; verified: true; verifiedAt: Date; type?: "card";
  providerCustomerId: string; providerPaymentMethodId: string;
  providerMandateRef?: string | null; networkTxId?: string | null; schemeRef?: string | null;
  brand: string; last4: string; expMonth: number; expYear: number;
};

/** Server-side result of the provider's authenticated CIT verification. Never accept a browser payload here. */
export async function saveVaultedPaymentMethod(tx: Tx, orgId: string, route: Route, input: VerifiedCard) {
  const { customerId, consentId, verifiedAt, providerCustomerId, providerPaymentMethodId, brand, last4, expMonth, expYear } = input;
  if (route.orgId !== orgId || route.paymentProvider === "stripe" || input.verified !== true || (input.type !== undefined && input.type !== "card")
    || !providerCustomerId?.trim() || !providerPaymentMethodId?.trim() || !consentId || !(verifiedAt instanceof Date)) {
    throw new WriteError(409, "A verified vaulted card on the customer's payment route is required");
  }
  requireCurrentCard(input, verifiedAt);
  await requireActiveCustomer(tx, orgId, customerId);
  await requireMitConsent(tx, orgId, customerId, consentId, verifiedAt);

  const a = paymentAccounts, m = paymentMerchantAccounts;
  const [active] = await tx.select({ id: a.id }).from(a).innerJoin(m, and(eq(m.orgId, a.orgId), eq(m.providerAccountId, a.id)))
    .where(and(eq(a.orgId, orgId), eq(a.id, route.accountId), eq(a.paymentProvider, route.paymentProvider), eq(a.live, route.live),
      isNull(a.retiredAt), eq(a.accepting, true), eq(m.id, route.merchantAccountId), eq(m.active, true))).for("share");
  if (!active) throw new WriteError(409, "Card verification route unavailable");

  const t = customerPaymentMethods;
  const binding = { paymentProvider: route.paymentProvider, providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId };
  const onRoute = and(eq(t.orgId, orgId), eq(t.paymentProvider, route.paymentProvider), eq(t.providerAccountId, route.accountId), eq(t.merchantAccountId, route.merchantAccountId));
  const purpose = `vault:${route.accountId}:${route.merchantAccountId}`;
  const refs = proposalReferences(orgId, purpose, "method", providerPaymentMethodId);
  // The ciphertext is randomized. Serialize by the provider's customer and token
  // across all retained key versions, so concurrent saves cannot change ownership.
  for (const key of [...proposalReferences(orgId, purpose, "customer", providerCustomerId), ...refs].sort()) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  }
  const [foreign] = await tx.select({ id: t.id }).from(t).where(and(onRoute, eq(t.providerCustomerId, providerCustomerId), ne(t.customerId, customerId))).limit(1);
  const [row] = await tx.select().from(t).where(and(onRoute, inArray(sql`split_part(${t.providerPaymentMethodId}, ':', 1)`, refs))).for("update");
  if (foreign || (row && (row.customerId !== customerId || row.providerCustomerId !== providerCustomerId || row.revokedAt || !row.mitEligible || row.consentId !== consentId || verifiedAt < row.updatedAt))) {
    throw new WriteError(409, "Conflicting, revoked or stale card verification");
  }
  if (row && verifiedAt.getTime() === row.updatedAt.getTime()) return row;
  const id = row?.id ?? randomUUIDv7();
  const summary = {
    brand, last4, expMonth, expYear, updatedAt: verifiedAt,
    providerMandateRef: sealVaultRef(orgId, id, "providerMandateRef", input.providerMandateRef),
    networkTxId: sealVaultRef(orgId, id, "networkTxId", input.networkTxId),
    schemeRef: sealVaultRef(orgId, id, "schemeRef", input.schemeRef),
  };
  if (row) {
    const [updated] = await tx.update(t).set({ ...summary, version: sql`${t.version} + 1` }).where(and(eq(t.orgId, orgId), eq(t.id, id))).returning();
    await queue(tx, orgId, "customer_payment_methods/update", updated);
    return updated;
  }
  const { ref } = sealSecret(orgId, purpose, providerPaymentMethodId, "method");
  const [saved] = await tx.insert(t).values({
    orgId, id, customerId, ...binding, ...summary, providerCustomerId, consentId, mitEligible: true, createdAt: verifiedAt,
    providerPaymentMethodId: `${ref}:${sealVaultRef(orgId, id, "providerPaymentMethodId", providerPaymentMethodId)}`,
  }).returning();
  await queue(tx, orgId, "customer_payment_methods/create", saved);
  return saved;
}
