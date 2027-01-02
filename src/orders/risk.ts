// Order risk: Shopify's OrderRiskAssessment. An assessment is a level (LOW, MEDIUM, HIGH) and the facts behind it, each fact a sentence with a
// sentiment (NEGATIVE speaks against the order, POSITIVE for it, NEUTRAL tells you something). The facts come from:
//   * Stripe Radar's outcome of the charge (risk level, score, the rule that fired);
//   * the card's checks (CVC, address line, postal code) and the card's country;
//   * billing country against shipping country;
//   * velocity: orders from the same email, or paid with the same card, in the 24 hours before this one;
//   * a first-time customer with a large order.
//
// The charge facts are read from the `charge.succeeded` event Stripe already sent (kept in cm__provider_events), so no call to Stripe is made here and
// an assessment can be re-run at any time. A charge that has not arrived yet is a fact too ("no card details"), not an error: the assessment
// runs again when the charge arrives.
//
// Level: each negative signal has a weight; HIGH is 70 or more, MEDIUM 20 or more, else LOW. Radar's highest risk alone is HIGH. A change of level
// (or of the facts) is stored as a new row, queues `orders/risk_assessment_changed`, and, when the shop's setting says so, puts a HIGH order on hold
// (the same hold a payment mismatch makes; cm.order.release_hold ends it). An order whose hold a person already ended is not held again.
import { randomUUIDv7 } from "node:crypto";
import { and, desc, eq, notInArray, or, sql } from "drizzle-orm";
import type { Queryable, Tx } from "../db/client.ts";
import { allColumns, packRow, unpackRow } from "../db/packed-rows.ts";
import { prepared, projection } from "../db/prepared.ts";
import { orderRiskAssessments, orders, providerEvents } from "../db/schema.ts";
import type { RiskFact } from "../db/schema.ts";
import type { PaymentProviderId } from "../payments/port.ts";
import { combinedRiskLevel, type RiskAssessmentRow } from "../fraud/gate.ts";
import { fraudGate } from "../fraud/store.ts";
import { logger } from "../ops/log.ts";
import type { MailingAddress } from "./address.ts";
import { orderGid, queueEvent, refuseImported } from "./common.ts";
import type { OrderRow } from "./common.ts";
import { editPayments } from "./payment-intents.ts";

export type RiskLevel = "LOW" | "MEDIUM" | "HIGH";
export type RiskAssessmentState = "complete" | "pending" | "not_applicable";
export type Check = "pass" | "fail" | "unavailable" | "unchecked" | null;

/** What a Stripe charge says about its payment, reduced to what the assessment reads. */
export type ChargeSignals = {
  radar: { level: "normal" | "elevated" | "highest" | "not_assessed" | null; score: number | null; rule: string | null };
  cvc: Check; avsPostal: Check; avsLine1: Check;
  fingerprint: string | null; cardCountry: string | null; billingCountry: string | null;
};

const check = (v: unknown): Check => (v === "pass" || v === "fail" || v === "unavailable" || v === "unchecked" ? v : null);
const country = (v: unknown): string | null => (typeof v === "string" && /^[A-Za-z]{2}$/.test(v) ? v.toUpperCase() : null);

/** Reads a Stripe charge object (as `charge.succeeded` carries it). Anything missing is null; the shape is Stripe's, parsed at this boundary. */
export function chargeSignalsOf(charge: unknown): ChargeSignals {
  const c = (charge ?? {}) as Record<string, any>;
  const outcome = (c.outcome ?? {}) as Record<string, any>;
  const card = (c.payment_method_details?.card ?? {}) as Record<string, any>;
  const level = outcome.risk_level;
  const rule = outcome.rule;
  return {
    radar: {
      level: level === "normal" || level === "elevated" || level === "highest" || level === "not_assessed" ? level : null,
      score: typeof outcome.risk_score === "number" ? outcome.risk_score : null,
      // `rule` is the rule's id when not expanded, or an object with the id and its predicate.
      rule: typeof rule === "string" ? rule : typeof rule?.predicate === "string" ? rule.predicate : typeof rule?.id === "string" ? rule.id : null,
    },
    cvc: check(card.checks?.cvc_check), avsPostal: check(card.checks?.address_postal_code_check), avsLine1: check(card.checks?.address_line1_check),
    fingerprint: typeof card.fingerprint === "string" ? card.fingerprint : null, cardCountry: country(card.country), billingCountry: country(c.billing_details?.address?.country),
  };
}

/** An address as the order keeps it: its country code, or null. */
export function countryOf(address: MailingAddress | null | undefined): string | null {
  return country(address?.countryCode);
}

/** Why no Stripe card charge signals are present on an order. */
export type PaymentRiskContext =
  | { kind: "stripe_pending" }
  | { kind: "free" }
  | { kind: "gift_card" }
  | { kind: "store_credit" }
  | { kind: "stored_value" }
  | { kind: "manual" }
  | { kind: "external_provider"; provider: Exclude<PaymentProviderId, "stripe"> }
  | { kind: "no_card_charge" };

const EXTERNAL_PROVIDER_LABELS: Readonly<Record<Exclude<PaymentProviderId, "stripe">, string>> = {
  paypal: "PayPal",
  braintree: "Braintree",
  adyen: "Adyen",
  nmi: "NMI",
  authorizenet: "Authorize.Net",
};

/** Everything one assessment reads. `charge` is null while Stripe's charge has not been seen or when card checks do not apply. */
export type RiskSignals = {
  charge: ChargeSignals | null;
  paymentContext?: PaymentRiskContext;
  billingCountry: string | null; shippingCountry: string | null;
  emailOrders24h: number; cardOrders24h: number; priorPaidOrders: number;
  totalMinor: bigint; currency: string;
};

/** A first order at or above this (minor units of any currency; a shop may raise it later) is a fact against the order. */
export const LARGE_FIRST_ORDER_MINOR = 50_000n;
export const VELOCITY_LIMIT = 3;

const WEIGHTS = { radarHighest: 100, radarElevated: 50, radarRule: 20, cvcFail: 30, avsFail: 25, countryMismatch: 20, emailVelocity: 30, cardVelocity: 40, firstLarge: 20 } as const;
export const HIGH_AT = 70;
export const MEDIUM_AT = 20;

const fact = (signal: string, sentiment: RiskFact["sentiment"], description: string): RiskFact => ({ signal, sentiment, description });

function missingChargeFact(ctx: PaymentRiskContext): RiskFact {
  switch (ctx.kind) {
    case "stripe_pending":
      return fact("charge", "NEUTRAL", "Stripe has not reported the card payment yet, so Radar and the card checks are not part of this assessment");
    case "gift_card":
      return fact("charge_not_applicable", "NEUTRAL", "This order was paid with a gift card, so card risk checks do not apply");
    case "store_credit":
      return fact("charge_not_applicable", "NEUTRAL", "This order was paid with store credit, so card risk checks do not apply");
    case "stored_value":
      return fact("charge_not_applicable", "NEUTRAL", "This order was paid with gift card and store credit, so card risk checks do not apply");
    case "free":
      return fact("charge_not_applicable", "NEUTRAL", "No card charge was taken for this free order, so card risk checks do not apply");
    case "manual":
      return fact("charge_not_applicable", "NEUTRAL", "This order was paid manually, so card risk checks do not apply");
    case "external_provider":
      return fact("charge_not_applicable", "NEUTRAL", `This payment was processed via ${EXTERNAL_PROVIDER_LABELS[ctx.provider]}, so Stripe Radar card checks do not apply`);
    case "no_card_charge":
      return fact("charge_not_applicable", "NEUTRAL", "No card charge was taken for this order, so card risk checks do not apply");
    default: {
      const exhaustive: never = ctx;
      throw new Error(`Unhandled payment risk context: ${JSON.stringify(exhaustive)}`);
    }
  }
}

/** The assessment of one order from its signals. Pure: the same signals give the same answer. */
export function assessSignals(s: RiskSignals): { level: RiskLevel; score: number; facts: RiskFact[]; assessmentState: RiskAssessmentState } {
  const facts: RiskFact[] = [];
  let score = 0;
  const bad = (weight: number, f: RiskFact) => { score += weight; facts.push(f); };
  const c = s.charge;

  if (!c) facts.push(missingChargeFact(s.paymentContext ?? { kind: "stripe_pending" }));
  else {
    const r = c.radar;
    if (r.level === "highest") bad(WEIGHTS.radarHighest, fact("radar", "NEGATIVE", `Stripe Radar rated this payment highest risk${r.score !== null ? ` (score ${r.score} of 99)` : ""}`));
    else if (r.level === "elevated") bad(WEIGHTS.radarElevated, fact("radar", "NEGATIVE", `Stripe Radar rated this payment elevated risk${r.score !== null ? ` (score ${r.score} of 99)` : ""}`));
    else if (r.level === "normal") facts.push(fact("radar", "POSITIVE", `Stripe Radar rated this payment normal risk${r.score !== null ? ` (score ${r.score} of 99)` : ""}`));
    else facts.push(fact("radar", "NEUTRAL", "Stripe Radar did not assess this payment"));
    if (r.rule) bad(WEIGHTS.radarRule, fact("radar_rule", "NEGATIVE", `A Radar rule matched this payment: ${r.rule}`));

    if (c.cvc === "fail") bad(WEIGHTS.cvcFail, fact("cvc", "NEGATIVE", "The card's security code (CVC) did not match"));
    else if (c.cvc === "pass") facts.push(fact("cvc", "POSITIVE", "The card's security code (CVC) matched"));
    else facts.push(fact("cvc", "NEUTRAL", "The card's security code (CVC) was not checked"));

    const avs = [c.avsPostal, c.avsLine1];
    if (avs.includes("fail")) bad(WEIGHTS.avsFail, fact("avs", "NEGATIVE", `The billing ${c.avsPostal === "fail" ? "postal code" : "street address"} did not match the card issuer's records (AVS)`));
    else if (avs.includes("pass")) facts.push(fact("avs", "POSITIVE", "The billing address matched the card issuer's records (AVS)"));
    else facts.push(fact("avs", "NEUTRAL", "The billing address was not checked against the card issuer (AVS)"));
  }

  const billing = s.billingCountry ?? s.charge?.billingCountry ?? null;
  if (billing && s.shippingCountry) {
    if (billing !== s.shippingCountry) bad(WEIGHTS.countryMismatch, fact("country", "NEGATIVE", `The billing country (${billing}) is not the shipping country (${s.shippingCountry})`));
    else facts.push(fact("country", "POSITIVE", `The billing and shipping countries match (${billing})`));
  }

  if (s.emailOrders24h >= VELOCITY_LIMIT) bad(WEIGHTS.emailVelocity, fact("email_velocity", "NEGATIVE", `${s.emailOrders24h + 1} orders from this email in 24 hours`));
  if (s.cardOrders24h >= VELOCITY_LIMIT) bad(WEIGHTS.cardVelocity, fact("card_velocity", "NEGATIVE", `${s.cardOrders24h + 1} orders paid with this card in 24 hours`));

  if (s.priorPaidOrders === 0) {
    if (s.totalMinor >= LARGE_FIRST_ORDER_MINOR) bad(WEIGHTS.firstLarge, fact("first_order_large", "NEGATIVE", "A first-time customer placed a large order"));
    else facts.push(fact("first_order", "NEUTRAL", "This is the customer's first order"));
  } else facts.push(fact("returning_customer", "POSITIVE", `The customer has ${s.priorPaidOrders} earlier paid order${s.priorPaidOrders === 1 ? "" : "s"}`));

  const assessmentState: RiskAssessmentState = c
    ? "complete"
    : (s.paymentContext ?? { kind: "stripe_pending" }).kind === "stripe_pending"
      ? "pending"
      : "not_applicable";

  return { level: score >= HIGH_AT ? "HIGH" : score >= MEDIUM_AT ? "MEDIUM" : "LOW", score, facts, assessmentState };
}

const DAY_MS = 24 * 3600 * 1000;
const chargeOf = (type: string) => sql`${providerEvents.type} = ${type}`;
// The payment intent a charge event names. Stripe's webhooks send its id (a string), never the expanded object, and the recovery path stores the id too. This exact
// expression is what cm__provider_events_charge_pi_ix (db/0287) indexes: the lookup below must keep to it, or it scans every stored charge (an OR with another path did).
const intentId = sql<string>`${providerEvents.payload} #>> '{data,object,payment_intent}'`;
const chargeIntentId = intentId;

/** Order placement and charge delivery share this lock so one can always see the other's committed row. */
export async function lockChargeAssessment(tx: Tx, orgId: string, paymentIntent: string | null | undefined): Promise<void> {
  if (paymentIntent) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`order-risk:${orgId}:${paymentIntent}`}, 0))`);
}

/** The latest charge Stripe reported for each of the order's payment intents. The intent expression is the one the index above covers. */
export const storedChargesQuery = prepared<[orgId: string, intents: string[]], { intent: string; charge: { created?: unknown } }>("stored_stripe_charges", sql`
  select distinct on (payload #>> '{data,object,payment_intent}') payload #>> '{data,object,payment_intent}' as intent, payload #> '{data,object}' as charge
  from base.cm__provider_events
  where org_id = $1 and provider = 'stripe' and type = 'charge.succeeded' and payload #>> '{data,object,payment_intent}' = any($2::text[])
  order by payload #>> '{data,object,payment_intent}', received_at desc, event_id desc`);

async function storedCharges(db: Queryable, orgId: string, intents: string[]) {
  if (!intents.length) return new Map<string, { created?: unknown }>();
  const rows = await storedChargesQuery(db, orgId, intents);
  return new Map(rows.map((row) => [row.intent, row.charge]));
}

/** Stripe's answer is in once a charge is stored, even if Radar did not assess it. */
export async function hasStripeRiskResult(db: Queryable, orgId: string, paymentIntent: string): Promise<boolean> {
  return (await storedCharges(db, orgId, [paymentIntent])).has(paymentIntent);
}

async function cardVelocity(db: Queryable, orgId: string, fingerprint: string | null, createdAt: unknown, ownIntents: string[]): Promise<number> {
  if (!fingerprint || typeof createdAt !== "number") return 0;
  // A later payment cannot change an earlier one's card velocity. Other payments for this order do not count either.
  const made = sql`(${providerEvents.payload} #>> '{data,object,created}')::bigint`;
  const [row] = await db.select({ n: sql<number>`count(distinct ${chargeIntentId})::int` }).from(providerEvents)
    .where(and(
      eq(providerEvents.orgId, orgId), eq(providerEvents.provider, "stripe"), chargeOf("charge.succeeded"),
      sql`${providerEvents.payload} #>> '{data,object,payment_method_details,card,fingerprint}' = ${fingerprint}`,
      notInArray(chargeIntentId, ownIntents),
      sql`${made} between ${createdAt - 86_400} and ${createdAt}`,
    ));
  return row.n;
}

const orderCounts = prepared<[orgId: string, email: string | null, customerId: string | null, orderId: string, since: Date, placedAt: Date],
  { emailOrders24h: number; priorPaidOrders: number }>("order_risk_counts", sql`
  select case when $2::text is null then 0 else (select count(*)::int from base.cm__orders
      where org_id = $1 and email = $2 and id <> $4 and placed_at >= $5 and placed_at <= $6) end as "emailOrders24h",
    case when $3::uuid is null then 0 else (select count(*)::int from base.cm__orders
      where org_id = $1 and customer_id = $3 and id <> $4 and placed_at < $6 and captured_minor > 0 and status <> 'cancelled') end as "priorPaidOrders"`);

const giftCardSaleExists = prepared<[orgId: string, orderId: string], { found: boolean }>("order_risk_has_gift_card_sale", sql`
  select exists (
    select 1 from base.cm__payment_transactions
    where org_id = $1 and order_id = $2 and provider = 'gift_card' and kind = 'sale' and status = 'succeeded'
  ) as found`);

async function paymentContextOf(db: Queryable, order: OrderRow, intents: readonly string[]): Promise<PaymentRiskContext> {
  if (intents.length > 0) return { kind: "stripe_pending" };
  if (order.paymentProvider && order.paymentProvider !== "stripe") {
    return { kind: "external_provider", provider: order.paymentProvider };
  }
  if (order.manualPayment) return { kind: "manual" };
  if ((order.stripeAmountTotalMinor ?? 0n) > 0n) return { kind: "stripe_pending" };
  if (order.totalMinor === 0n) return { kind: "free" };
  const hasStoreCredit = order.storeCreditMinor > 0n;
  if (hasStoreCredit && order.storeCreditMinor >= order.totalMinor) {
    return { kind: "store_credit" };
  }
  const [gc] = await giftCardSaleExists(db, order.orgId, order.id);
  const hasGiftCard = Boolean(gc?.found);
  if (hasGiftCard && hasStoreCredit) return { kind: "stored_value" };
  if (hasGiftCard) return { kind: "gift_card" };
  if (hasStoreCredit) return { kind: "store_credit" };
  if (order.stripeCheckoutSessionId && !order.stripeCheckoutSessionId.startsWith("free_")) {
    return { kind: "stripe_pending" };
  }
  return { kind: "no_card_charge" };
}

/** Scores each payment independently and keeps the one with the worst combined signals. */
async function assessPayments(db: Queryable, order: OrderRow) {
  const { orgId } = order;
  const since = new Date(order.placedAt.getTime() - DAY_MS);
  const edits = await editPayments(db, order);
  const intents = [...(order.stripePaymentIntentId ? [order.stripePaymentIntentId] : []), ...edits.map((edit) => edit.paymentIntent)];
  const charges = await storedCharges(db, orgId, intents);
  // An order with no email (a draft paid by hand) shares it with no other order. Both counts in one statement.
  const { emailOrders24h, priorPaidOrders } = !order.email && !order.customerId ? { emailOrders24h: 0, priorPaidOrders: 0 }
    : (await orderCounts(db, orgId, order.email || null, order.customerId || null, order.id, since, order.placedAt))[0];
  const common = {
    billingCountry: countryOf(order.billingAddress), shippingCountry: countryOf(order.shippingAddress),
    emailOrders24h, priorPaidOrders, totalMinor: order.totalMinor, currency: order.currency,
  };
  let worst: ReturnType<typeof assessSignals> | undefined;
  for (const intent of intents) {
    const raw = charges.get(intent);
    if (!raw) continue;
    const charge = chargeSignalsOf(raw);
    const result = assessSignals({ ...common, charge, cardOrders24h: await cardVelocity(db, orgId, charge.fingerprint, raw.created, intents) });
    if (!worst || result.score > worst.score) worst = result;
  }
  return {
    result: worst ?? assessSignals({ ...common, charge: null, paymentContext: await paymentContextOf(db, order, intents), cardOrders24h: 0 }),
    stripeRiskReady: order.stripePaymentIntentId !== null && charges.has(order.stripePaymentIntentId),
  };
}

const sameFacts = (a: RiskFact[], b: RiskFact[]) => JSON.stringify(a) === JSON.stringify(b);
const addReason = (current: string | null, reason: string) => (current ? `${current}; ${reason}` : reason);

export type AssessmentRow = typeof orderRiskAssessments.$inferSelect;

export function assessmentStateOf(facts: readonly Pick<RiskFact, "signal">[]): RiskAssessmentState {
  const chargeFact = facts.find((f) => f.signal === "charge" || f.signal === "charge_not_applicable");
  if (!chargeFact) return "complete";
  if (chargeFact.signal === "charge_not_applicable") return "not_applicable";
  return "pending";
}

export const assessmentView = (a: Pick<AssessmentRow, "id" | "riskLevel" | "provider" | "facts" | "createdAt">) => ({
  id: a.id, riskLevel: a.riskLevel, assessmentState: assessmentStateOf(a.facts), provider: a.provider, createdAt: a.createdAt.toISOString(),
  facts: a.facts.map((f) => ({ description: f.description, sentiment: f.sentiment, signal: f.signal })),
});

/** The newest assessment of an order, or null when it was never assessed. */
export async function latestAssessment(db: Queryable, orgId: string, orderId: string): Promise<AssessmentRow | null> {
  const [row] = await db.select().from(orderRiskAssessments).where(and(eq(orderRiskAssessments.orgId, orgId), eq(orderRiskAssessments.orderId, orderId)))
    .orderBy(desc(orderRiskAssessments.createdAt), desc(orderRiskAssessments.id)).limit(1);
  return row ?? null;
}

/**
 * The body of `orders/risk_assessment_changed` as a subscriber receives it. Outward fields follow Shopify's webhook (the order's gid is
 * `admin_graphql_api_order_id`, levels are lowercase); inside, and in the admin API, a level keeps the GraphQL enum (LOW, MEDIUM, HIGH).
 * Keys beside Shopify's are recorded in src/orders/contracts/orders-risk_assessment_changed.json, which a test compares this body with.
 */
export function riskAssessmentBody(order: Pick<OrderRow, "legacyId">, a: { level: RiskLevel; previous: RiskLevel | null; facts: { sentiment: string; description: string }[]; held: boolean; now: Date; provider?: string; orderLevel?: RiskLevel | null }) {
  return {
    admin_graphql_api_order_id: orderGid(order), risk_level: a.level.toLowerCase(), order_id: Number(order.legacyId), previous_risk_level: a.previous?.toLowerCase() ?? null,
    provider_title: PROVIDER_TITLES[a.provider ?? "archway"] ?? a.provider ?? "Archway", facts: a.facts.map((f) => ({ sentiment: f.sentiment, description: f.description })), held: a.held, created_at: a.now.toISOString(),
    order_risk_level: (a.orderLevel ?? a.level).toLowerCase(),
  };
}

const PROVIDER_TITLES: Readonly<Record<string, string>> = { archway: "Archway", signifyd: "Signifyd", nofraud: "NoFraud" };

const LEVELS = new Set<string>(["LOW", "MEDIUM", "HIGH"]);
const latestPerSource = prepared<[orgId: string, orderId: string], { id: string; provider: string; risk_level: string; created_at: Date }>("order_risk_latest_per_source", sql`
  select distinct on (provider) id, provider, risk_level, created_at from base.cm__order_risk_assessments
  where org_id = $1 and order_id = $2 order by provider, created_at desc, id desc`);

export async function deriveRiskLevel(tx: Queryable, orgId: string, orderId: string): Promise<RiskLevel | null> {
  const rows = await latestPerSource(tx, orgId, orderId);
  if (rows.some((r) => !LEVELS.has(r.risk_level))) return "HIGH";
  try {
    return combinedRiskLevel(rows.map((r): RiskAssessmentRow => ({ id: r.id, provider: r.provider, riskLevel: r.risk_level as RiskLevel, createdAt: new Date(r.created_at).toISOString() })));
  } catch {
    return "HIGH";
  }
}

const assessmentFields = allColumns(orderRiskAssessments);
const riskPolicy = prepared<[orgId: string, orderId: string], { hold: boolean | null; previous: (string | null)[] | null; others: boolean }>("order_risk_policy_archway", sql`
  select (select hold_high_risk_orders from base.cm__shops where org_id = $1) as hold,
    exists (select from base.cm__order_risk_assessments where org_id = $1 and order_id = $2 and provider <> 'archway') as others,
    (select ${packRow(assessmentFields)} from base.cm__order_risk_assessments where org_id = $1 and order_id = $2 and provider = 'archway'
      order by created_at desc, id desc limit 1) as previous`);
const orderResult = projection(allColumns(orders));
const lockOrder = prepared<[orgId: string, orderId: string], OrderRow>("lock_order_for_risk", sql`
  select ${orderResult.columns} from base.cm__orders where org_id = $1 and id = $2 for update`, orderResult);
const rateOrder = prepared<[orgId: string, orderId: string, level: RiskLevel, at: Date], OrderRow>("update_order_risk", sql`
  update ${orders} set risk_level = $3, updated_at = $4, version = version + 1
  where org_id = $1 and id = $2 returning ${orderResult.columns}`, orderResult);
const insertAssessment = prepared<[orgId: string, id: string, orderId: string, level: RiskLevel, facts: string, createdAt: Date, provider: string], { fields: (string | null)[] }>("insert_order_risk_assessment_by_provider", sql`
  insert into base.cm__order_risk_assessments (org_id, id, order_id, risk_level, facts, created_at, provider) values ($1, $2, $3, $4, $5::jsonb, $6, $7)
  returning ${packRow(assessmentFields)} as fields`);

export async function appendAssessment(tx: Tx, orgId: string, orderId: string, provider: string, level: RiskLevel, facts: RiskFact[], at: Date): Promise<AssessmentRow> {
  return unpackRow(assessmentFields, (await insertAssessment(tx, orgId, randomUUIDv7(), orderId, level, JSON.stringify(facts), at, provider))[0].fields);
}

/**
 * Assesses one order under its row lock. Repeating an assessment with the same facts writes only if the current policy puts the order on hold.
 */
export async function assessOrder(
  tx: Tx,
  orgId: string,
  orderId: string,
  now: Date,
  opts: { deferEvent?: boolean } = {},
): Promise<{
  order: OrderRow;
  assessment: AssessmentRow;
  changed: boolean;
  held: boolean;
  stripeRiskReady: boolean;
  riskReady: boolean;
  holdHighRiskOrders: boolean;
  queueRiskEvent?: () => Promise<void>;
}> {
  const [order] = await lockOrder(tx, orgId, orderId);
  if (!order) throw new Error(`Order ${orderId} does not exist`);
  // MQ6 (IMP x ORD): an imported order's risk was Shopify's to judge; Archway holds no payment of it to assess.
  refuseImported(order);
  const { result, stripeRiskReady } = await assessPayments(tx, order);
  const riskReady = stripeRiskReady || (await fraudGate(tx, order)).status === "satisfied";
  const [policy] = await riskPolicy(tx, orgId, orderId);
  const holdHighRiskOrders = policy.hold ?? true;
  const hold = result.level === "HIGH" && holdHighRiskOrders && order.status !== "cancelled" && order.holdResolution === null && order.holdReason === null;
  const previous = policy.previous ? unpackRow(assessmentFields, policy.previous) : null;
  if (!hold && previous && previous.riskLevel === result.level && sameFacts(previous.facts, result.facts)) {
    return { order, assessment: previous, changed: false, held: false, stripeRiskReady, riskReady, holdHighRiskOrders };
  }

  // A charge's event can predate order placement. Keep history in the order assessments were applied.
  const assessedAt = new Date(Math.max(now.getTime(), order.updatedAt.getTime(), previous ? previous.createdAt.getTime() + 1 : 0));
  const assessment = await appendAssessment(tx, orgId, orderId, "archway", result.level, result.facts, assessedAt);
  const level = policy.others ? (await deriveRiskLevel(tx, orgId, orderId)) ?? result.level : result.level;
  const why = result.facts.filter((f) => f.sentiment === "NEGATIVE").map((f) => f.description).join("; ");
  const reason = `Order risk is high: ${why}`;
  const [after] = hold
    ? await tx.update(orders).set({
      riskLevel: level, updatedAt: assessedAt, version: sql`${orders.version} + 1`,
      holdReason: addReason(order.holdReason, reason), attentionReason: addReason(order.attentionReason, reason),
    }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId))).returning()
    : await rateOrder(tx, orgId, orderId, level, assessedAt);
  if (hold) logger.warn("order.held_for_risk", { orgId, orderId, level: result.level });
  const body = riskAssessmentBody(order, { level: result.level, previous: previous?.riskLevel ?? null, facts: result.facts, held: hold, now: assessedAt, provider: "archway", orderLevel: level });
  const emitRiskEvent = () => queueEvent(tx, orgId, "orders/risk_assessment_changed", body);
  if (opts.deferEvent) {
    return { order: after, assessment, changed: true, held: hold, stripeRiskReady, riskReady, holdHighRiskOrders, queueRiskEvent: emitRiskEvent };
  }
  await emitRiskEvent();
  return { order: after, assessment, changed: true, held: hold, stripeRiskReady, riskReady, holdHighRiskOrders };
}
