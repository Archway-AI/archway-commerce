import { orgInScope } from "../db/org-scope.ts";
import { sql } from "drizzle-orm";
import type { StripeEvent } from "../checkout/stripe.ts";
import type { Queryable } from "../db/client.ts";
import { fromStripeAmount, money } from "../money/money.ts";
import { paymentsFor } from "../shop/payments.ts";
import type { Amount, Payment, PaymentProviderId, Refund, Route } from "./port.ts";

export type PaymentEventEnvelope = { route: Route; eventId: string; occurredAt: string; version: 1 };
export type PaymentReferences = {
  providerPaymentId: string | null;
  providerChargeId: string | null;
  providerRefundId: string | null;
  providerDisputeId: string | null;
};
export type NormalizedPaymentEvent = PaymentEventEnvelope & Partial<PaymentReferences> & (
  | { kind: "payment"; payment: Payment }
  | { kind: "refund"; refund: Refund }
  | { kind: "dispute"; id: string; paymentId: string; amount: Amount; state: "open" | "won" | "lost" | "closed"; dueAt: string | null }
  | { kind: "method"; customerId: string; methodId: string; state: "attached" | "updated" | "revoked" }
  | { kind: "billing"; engine: "stripe_billing"; subscriptionId: string; invoiceId: string | null; state: "changed" | "cancelled" | "paid" | "failed" | "challenged" }
  | { kind: "finance"; payoutId: string }
  | { kind: "risk"; chargeId: string }
  | { kind: "ignored"; reason: "unsupported" | "foreign" }
);

export type WebhookVerificationResult<T = NormalizedPaymentEvent> = { ok: true; events: readonly [T, ...T[]] } | { ok: false; status: 400 | 401 | 503 };
export interface PaymentWebhookVerifier<T = NormalizedPaymentEvent> {
  readonly provider: PaymentProviderId;
  verify(body: Buffer, headers: Headers): Promise<WebhookVerificationResult<T>>;
}

type SavedRoute = {
  paymentProvider?: PaymentProviderId | null;
  providerAccountId?: string | null;
  merchantAccountId?: string | null;
};
export function routeColumns(row?: SavedRoute | null) {
  return { paymentProvider: row?.paymentProvider ?? null, providerAccountId: row?.providerAccountId ?? null, merchantAccountId: row?.merchantAccountId ?? null };
}

type VerifiedStripe = Route & { principal: string; authMode: "byok" | "connect_standard" };
// Invalidation is process-local. Once merchant_ref no longer starts with "pending:", saved bindings
// rely on account_id, merchant_account_id and merchant_ref remaining immutable across cutovers.
const verified = new Map<string, { db: WeakRef<Queryable>; route: VerifiedStripe; expires: number }>();
let generation = 0;

export function invalidatePaymentRoutes(orgId: string) {
  generation++;
  for (const [key, entry] of verified) if (entry.route.orgId === orgId) verified.delete(key);
}

export function resetPaymentRoutesForTest() {
  generation++;
  verified.clear();
}

// New traffic uses the current principal. Existing obligations retain both account IDs across retirement.
export async function stripeConnection(db: Queryable, orgId: string, live: boolean,
  saved?: { providerAccountId: string; merchantAccountId: string }): Promise<VerifiedStripe | null> {
  // Only immutable historical bindings on the same tenant-bound pool. Never publish an uncommitted route
  // or use the cache for eligibility, acceptance, or the shop's current principal.
  const key = saved && "$client" in db && orgInScope() === orgId
    ? JSON.stringify([orgId, "stripe", live, saved.providerAccountId, saved.merchantAccountId]) : undefined;
  const epoch = generation;
  if (key) {
    const hit = verified.get(key);
    if (hit && hit.db.deref() === db && hit.expires > performance.now()) return hit.route;
  }
  const { rows } = await db.execute<{ id: string; merchant_ref: string; auth_mode: VerifiedStripe["authMode"]; child: string | null }>(sql`
    select a.id, a.merchant_ref, a.auth_mode, m.id as child
    from base.cm__payment_accounts a join base.cm__shops s using (org_id)
    left join base.cm__payment_merchant_accounts m on m.org_id = a.org_id and m.provider_account_id = a.id
      and m.external_ref = a.merchant_ref
      and ${saved ? sql`m.id = ${saved.merchantAccountId}` : sql`m.active`}
    where a.org_id = ${orgId} and a.payment_provider = 'stripe' and a.live = ${live}
      and ${saved ? sql`a.id = ${saved.providerAccountId}` : sql`a.retired_at is null and a.accepting
        and (s.stripe_account_id is null or s.stripe_account_id = a.merchant_ref)`}`);
  if (!saved && !rows.length) {
    // Only shops predating Stripe registration can take the legacy unscoped path.
    const registered = await db.execute(sql`select 1 from base.cm__payment_accounts
      where org_id = ${orgId} and payment_provider = 'stripe' limit 1`);
    if (!registered.rows.length) return null;
  }
  const r = rows[0];
  if (rows.length !== 1 || !r.child || r.merchant_ref.startsWith("pending:")) throw new Error("Stripe connection unavailable");
  const route = Object.freeze({ orgId, paymentProvider: "stripe" as const, live, accountId: r.id, merchantAccountId: r.child, principal: r.merchant_ref, authMode: r.auth_mode });
  if (key && epoch === generation) {
    verified.set(key, { db: new WeakRef(db), route, expires: performance.now() + 15_000 });
    if (verified.size > 512) verified.delete(verified.keys().next().value!);
  }
  return route;
}

export async function assertStripeRoute(db: Queryable, orgId: string, row: SavedRoute & {
  provider?: string | null; payment_provider?: string | null; provider_account_id?: string | null; merchant_account_id?: string | null;
}, expected?: Route | null): Promise<Route | null> {
  const provider = row.paymentProvider ?? row.payment_provider ?? row.provider;
  const parent = row.providerAccountId ?? row.provider_account_id;
  const child = row.merchantAccountId ?? row.merchant_account_id;
  if (!parent && !child && (!provider || (provider === "stripe" && row.provider === "stripe"))) return null;
  if (provider !== "stripe" || !parent || !child) throw new Error("Stripe route mismatch");
  const route = expected === undefined ? await stripeConnection(db, orgId, paymentsFor(orgId).livemode,
    { providerAccountId: parent, merchantAccountId: child }) : expected;
  if (!route || route.orgId !== orgId || route.paymentProvider !== provider ||
      route.accountId !== parent || route.merchantAccountId !== child) throw new Error("Stripe route mismatch");
  return route;
}

function id(value: unknown): string | null {
  if (typeof value === "string") return value;
  return value && typeof value === "object" && "id" in value && typeof value.id === "string" ? value.id : null;
}
const objectOf = (event: StripeEvent) => (event.data?.object ?? {}) as unknown as Record<string, unknown>;

export function stripeReferences(event: StripeEvent): PaymentReferences {
  const o = objectOf(event);
  const type = event.type;
  const dispute = type.startsWith("charge.dispute.");
  const refund = type.startsWith("refund.") || type.startsWith("charge.refund.");
  const charge = type.startsWith("charge.") && !dispute && !refund;
  const intent = o.payment_intent as { latest_charge?: unknown } | null;
  const refunds = (o.refunds as { data?: unknown[] } | undefined)?.data;
  return {
    providerPaymentId: type.startsWith("payment_intent.") ? id(o) : id(intent),
    providerChargeId: charge ? id(o) : id(o.charge ?? o.charge_id ?? o.latest_charge ?? intent?.latest_charge),
    providerRefundId: refund ? id(o) : refunds?.length === 1 ? id(refunds[0]) : null,
    providerDisputeId: dispute ? id(o) : null,
  };
}

export function normalizeStripeEvent(route: Route, event: StripeEvent): NormalizedPaymentEvent {
  const o = objectOf(event);
  const type = event.type;
  const refs = stripeReferences(event);
  const base = { route, eventId: event.id, occurredAt: new Date(event.created * 1000).toISOString(), version: 1 as const, ...refs };
  const ignored = { ...base, kind: "ignored", reason: "unsupported" } as const;
  const objectId = id(o);
  if (route.paymentProvider !== "stripe" || route.live !== event.livemode) return { ...ignored, reason: "foreign" };
  if (!objectId) return ignored;
  const amount = (value: unknown): Amount | null => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || typeof o.currency !== "string") return null;
    try { return money(fromStripeAmount(value, o.currency), o.currency); }
    catch { return null; }
  };
  const paymentId = refs.providerPaymentId;
  const session = type.startsWith("checkout.session.");
  if (session || type.startsWith("payment_intent.")) {
    const total = amount(session ? o.amount_total : o.amount);
    if (!total) return ignored;
    const state = type.endsWith(".expired") ? "expired" : type.endsWith(".canceled") ? "voided"
      : type.endsWith("payment_failed") ? "declined" : o.status === "requires_capture" ? "authorized"
      : o.status === "requires_action" ? "action" : o.payment_status === "paid" || o.payment_status === "no_payment_required"
        || type === "payment_intent.succeeded" || type.endsWith(".async_payment_succeeded") ? "paid"
      : o.status === "open" ? "open" : "processing";
    return { ...base, kind: "payment", payment: { state, amount: total, sessionId: session ? objectId : null,
      paymentId, chargeId: refs.providerChargeId, checkoutId: id((o.metadata as { checkout_id?: string })?.checkout_id ?? o.client_reference_id) ?? "" } };
  }
  if (refs.providerDisputeId) {
    const due = (o.evidence_details as { due_by?: number })?.due_by;
    const total = amount(o.amount);
    if (!total) return ignored;
    return { ...base, kind: "dispute", id: objectId, paymentId: paymentId ?? "", amount: total,
      state: o.status === "won" || o.status === "lost" ? o.status : type.endsWith(".closed") ? "closed" : "open",
      dueAt: due ? new Date(due * 1000).toISOString() : null };
  }
  if (refs.providerRefundId || type === "charge.refunded") {
    const charge = type === "charge.refunded";
    const item = charge ? (o.refunds as { data?: Record<string, unknown>[] })?.data?.[0] : o;
    const total = amount(item?.amount ?? o.amount_refunded);
    if (!total || !refs.providerRefundId) return ignored;
    return { ...base, kind: "refund", refund: { id: refs.providerRefundId, paymentId: paymentId ?? "", amount: total,
      status: item?.status === "failed" || item?.status === "canceled" || type === "refund.failed" ? "failed" : item?.status === "succeeded" ? "succeeded" : "pending" } };
  }
  if (type.startsWith("payment_method.")) return { ...base, kind: "method", methodId: objectId, customerId: id(o.customer) ?? id((event.data.previous_attributes as { customer?: unknown })?.customer) ?? "",
    state: type.endsWith(".detached") ? "revoked" : type.endsWith(".attached") ? "attached" : "updated" };
  if (type.startsWith("invoice.") || type.startsWith("customer.subscription.")) {
    const invoice = type.startsWith("invoice.");
    return { ...base, kind: "billing", engine: "stripe_billing", invoiceId: invoice ? objectId : null,
      subscriptionId: invoice ? id(o.subscription ?? (o.parent as { subscription_details?: { subscription?: unknown } })?.subscription_details?.subscription) ?? "" : objectId,
      state: type.endsWith(".deleted") ? "cancelled" : type === "invoice.paid" ? "paid" : type === "invoice.payment_failed" ? "failed" : type === "invoice.payment_action_required" ? "challenged" : "changed" };
  }
  if (type.startsWith("payout.")) return { ...base, kind: "finance", payoutId: objectId };
  if (type === "charge.succeeded") return { ...base, kind: "risk", chargeId: objectId };
  return ignored;
}
