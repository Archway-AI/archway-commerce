// FakeSignifyd: an offline, stateful transport double for the Signifyd v3 adapter (ADR §5.1 wire contracts). It enforces Basic auth with
// the team key, JSON bodies, decimal amounts the currency can hold, the event order (a fulfilment, return, cancellation or claim needs a
// scored case; nothing ships after a cancellation; a claim needs an approved guarantee and a dispute reference), pre-auth then post-auth on
// one case, review → approve / review → decline transitions, signed webhooks with monotonic revisions (and stale replays for fencing
// tests), guarantee claim won/lost, and timeout, lost-response, HTTP and malformed-response injection. No socket is opened.
import { toMinor } from "../money/money.ts";
import type { Transport } from "./http.ts";
import { SIGNIFYD_BASE, SIGNIFYD_PATHS, SIGNIFYD_SIGNATURE_HEADER, signifydSignature } from "./signifyd-adapter.ts";

type Json = Record<string, unknown>;
export type SignifydAction = "ACCEPT" | "HOLD" | "REJECT";
export type FakeSignifydFault = number | "timeout" | "lose_response" | "malformed";

type Case = {
  signifydId: number; orderId: string; action: SignifydAction; score: number; reason: string;
  amount: number; currency: string;
  guarantee: "APPROVED" | "DECLINED" | "PENDING" | null; decidedAt: number;
  checkout: boolean; sale: boolean; cancelled: boolean; fulfillments: string[]; returns: string[];
};
type Claim = { signifydClaimId: number; claimId: string; orderId: string; disputeId: string; status: "PENDING" | "CLOSED"; disposition: "APPROVED" | "DECLINED" | null; updatedAt: number };
const SHIPMENT_STATUSES = new Set(["WAITING_FOR_PICKUP", "IN_TRANSIT", "OUT_FOR_DELIVERY", "FAILED_ATTEMPT", "DELIVERED", "EXCEPTION"]);
export type SignedWebhook = { rawBody: string; headers: Record<string, string> };

function hang(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (!signal) return;
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}
const json = (status: number, body?: object) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export class FakeSignifyd {
  readonly apiKey: string;
  guaranteeEnabled = true;
  /** Clock in epoch milliseconds; every decision and claim change advances it so revisions are strictly increasing. */
  now = Date.UTC(2026, 11, 1, 12);
  failNext?: FakeSignifydFault;
  /** Scripted first decisions by case (checkout id). Unscripted cases: email containing "+review" holds, "+reject" rejects, else accept. */
  readonly script = new Map<string, SignifydAction>();
  readonly cases = new Map<string, Case>();
  readonly claims = new Map<string, Claim>();
  readonly requests: { method: string; path: string; body: Json | null; authorization: string | null }[] = [];
  calls = 0;
  private seq = 0;

  constructor(apiKey = "fake-signifyd-team-key") {
    this.apiKey = apiKey;
  }

  private tick() { this.now += 1000; return this.now; }

  readonly transport: Transport = async (url, init) => {
    this.calls++;
    const fault = this.failNext;
    this.failNext = undefined;
    if (!url.startsWith(SIGNIFYD_BASE + "/") || init.redirect !== "error") return json(400);
    const headers = new Headers(init.headers);
    const authorization = headers.get("authorization");
    if (authorization !== "Basic " + Buffer.from(this.apiKey + ":").toString("base64")) return json(401);
    if (fault === "timeout") return hang(init.signal);
    if (typeof fault === "number") return json(fault);
    const path = url.slice(SIGNIFYD_BASE.length);
    let body: Json | null = null;
    if (init.method === "POST") {
      if (headers.get("content-type") !== "application/json") return json(415);
      try { body = JSON.parse(String(init.body)); } catch { return json(400); }
    } else if (init.method !== "GET") return json(405);
    this.requests.push({ method: String(init.method), path, body, authorization: null });
    const [status, result] = this.route(String(init.method), path, body);
    if (fault === "lose_response") return hang(init.signal);
    if (fault === "malformed" && result && "decision" in result) return json(status, { ...result, decision: { score: "high" } });
    return json(status, result);
  };

  private decisionBody(c: Case) {
    return {
      signifydId: c.signifydId, orderId: c.orderId,
      decision: { checkpointAction: c.action, score: c.score, checkpointActionReason: c.reason, createdAt: new Date(c.decidedAt).toISOString() },
      ...(c.guarantee === null ? {} : {
        coverage: c.guarantee === "APPROVED" ? { allChargebacks: { amount: c.amount, currency: c.currency } } : {},
      }),
    };
  }

  private guaranteeFor(action: SignifydAction) {
    if (!this.guaranteeEnabled) return null;
    return action === "ACCEPT" ? "APPROVED" : action === "REJECT" ? "DECLINED" : "PENDING";
  }

  private score(orderId: string, body: Json, preAuth: boolean): { score: number; action: SignifydAction; amount: number; currency: string } | null {
    const purchase = (body.purchase ?? {}) as Json;
    const code = String(purchase.currency ?? "");
    if (typeof purchase.totalPrice !== "number" || !Number.isFinite(purchase.totalPrice)) return null;
    try {
      toMinor(String(purchase.totalPrice), code);
      for (const p of (purchase.products ?? []) as Json[]) {
        if (typeof p.itemPrice !== "number" || !Number.isFinite(p.itemPrice)) return null;
        toMinor(String(p.itemPrice), code);
      }
    } catch { return null; }
    if (!Array.isArray(purchase.products) || !purchase.products.length || !Array.isArray(body.transactions) || !body.transactions.length) return null;
    if (body.userAccount !== undefined) {
      const ua = body.userAccount as Json;
      if (typeof ua.username !== "string" || !ua.username) return null;
    }
    for (const tx of body.transactions as Json[]) {
      if (typeof tx.amount !== "number" || !Number.isFinite(tx.amount)) return null;
      if (preAuth && ("transactionId" in tx || "gatewayStatusCode" in tx || "verifications" in tx)) return null;
      if (!preAuth && (typeof tx.transactionId !== "string" || typeof tx.gatewayStatusCode !== "string")) return null;
    }
    const scripted = this.script.get(orderId);
    const email = String(purchase.confirmationEmail ?? "");
    const action: SignifydAction = scripted ?? (email.includes("+reject") ? "REJECT" : email.includes("+review") ? "HOLD" : "ACCEPT");
    return { score: action === "ACCEPT" ? 120 : action === "HOLD" ? 520 : 940, action, amount: purchase.totalPrice, currency: code };
  }

  private route(method: string, path: string, body: Json | null): [number, object | undefined] {
    if (method === "GET") {
      const match = /^\/orders\/([^/]+)\/decision$/.exec(path);
      if (!match) return [404, undefined];
      const c = this.cases.get(decodeURIComponent(match[1]));
      return c ? [200, this.decisionBody(c)] : [404, undefined];
    }
    const b = body!;
    const orderId = typeof b.orderId === "string" ? b.orderId : "";
    if (!orderId) return [400, { messages: ["orderId is required"] }];
    if (path === SIGNIFYD_PATHS.checkout || path === SIGNIFYD_PATHS.sale) {
      const preAuth = path === SIGNIFYD_PATHS.checkout;
      if (preAuth && b.checkoutId !== orderId) return [400, { messages: ["checkoutId is required"] }];
      const scored = this.score(orderId, b, preAuth);
      if (!scored) return [400, { messages: ["invalid purchase"] }];
      const existing = this.cases.get(orderId);
      if (existing) {
        if (existing.cancelled) return [409, undefined];
        if (preAuth && existing.checkout) return [409, undefined];
        if (!preAuth && existing.sale) return [200, this.decisionBody(existing)]; // replayed sale: same case, same decision
        if (preAuth) existing.checkout = true; else existing.sale = true;
        return [200, this.decisionBody(existing)];
      }
      const c: Case = {
        signifydId: ++this.seq, orderId, action: scored.action, score: scored.score, reason: `SIGNIFYD_${scored.action}`,
        amount: scored.amount, currency: scored.currency,
        guarantee: this.guaranteeFor(scored.action), decidedAt: this.tick(),
        checkout: preAuth, sale: !preAuth, cancelled: false, fulfillments: [], returns: [],
      };
      this.cases.set(orderId, c);
      return [200, this.decisionBody(c)];
    }
    const c = this.cases.get(orderId);
    if (!c) return [404, undefined];
    if (path === SIGNIFYD_PATHS.fulfillment) {
      if (b.fulfillmentStatus === "CANCELED") {
        c.cancelled = true;
        return [200, { orderId, shipmentIds: c.fulfillments }];
      }
      if (!c.sale) return [409, { messages: ["no sale for this order"] }];
      if (c.cancelled) return [409, { messages: ["order cancelled"] }];
      const items = Array.isArray(b.fulfillments) ? (b.fulfillments as Json[]) : [];
      if (!items.length || items.some(f => typeof f.shipmentId !== "string" || !SHIPMENT_STATUSES.has(String(f.shipmentStatus)))) return [400, undefined];
      for (const f of items) if (!c.fulfillments.includes(String(f.shipmentId))) c.fulfillments.push(String(f.shipmentId));
      return [200, { orderId, shipmentIds: c.fulfillments }];
    }
    if (path === SIGNIFYD_PATHS.return) {
      if (!c.sale || typeof b.returnId !== "string" || b.returnStatus !== "REFUNDED") return [400, undefined];
      const refund = (b.refund ?? {}) as Json;
      if (typeof refund.amount !== "number" || !Number.isFinite(refund.amount)) return [400, undefined];
      try { if (toMinor(String(refund.amount), String(refund.currency)) <= 0n) return [400, undefined]; } catch { return [400, undefined]; }
      if (!c.returns.includes(b.returnId)) c.returns.push(b.returnId);
      return [200, { orderId, returnId: b.returnId }];
    }
    if (path === SIGNIFYD_PATHS.claim) {
      if (c.guarantee !== "APPROVED") return [400, { messages: ["order has no approved guarantee"] }];
      const chargeback = (b.chargeback ?? {}) as Json;
      const reason = (chargeback.reason ?? {}) as Json;
      if (typeof b.chargebackId !== "string" || !b.chargebackId || typeof reason.processorReasonDescription !== "string" || !reason.processorReasonDescription.trim()) return [400, undefined];
      const prior = [...this.claims.values()].find(cl => cl.orderId === orderId && cl.disputeId === b.chargebackId);
      if (prior) {
        return [200, { orderId, signifydId: c.signifydId, chargebackCaseSummary: { chargebackSummary: {}, claimSummary: { signifydClaimId: prior.signifydClaimId, status: prior.status, ...(prior.disposition ? { disposition: prior.disposition } : {}) } } }];
      }
      const signifydClaimId = ++this.seq;
      const claim: Claim = { signifydClaimId, claimId: String(signifydClaimId), orderId, disputeId: b.chargebackId, status: "PENDING", disposition: null, updatedAt: this.tick() };
      this.claims.set(claim.claimId, claim);
      return [200, { orderId, signifydId: c.signifydId, chargebackCaseSummary: { chargebackSummary: {}, claimSummary: { signifydClaimId: claim.signifydClaimId, status: claim.status } } }];
    }
    return [404, undefined];
  }

  /** Signs a body exactly as Signifyd does: Base64 HMAC-SHA256 of the raw bytes under the team API key. */
  sign(body: object, key = this.apiKey): SignedWebhook {
    const rawBody = JSON.stringify(body);
    return { rawBody, headers: { [SIGNIFYD_SIGNATURE_HEADER]: signifydSignature(key, rawBody), "Content-Type": "application/json" } };
  }

  /** The case's current decision as a signed webhook. Keep an old one to replay it out of order later. */
  decisionWebhook(orderId: string): SignedWebhook {
    const c = this.cases.get(orderId);
    if (!c) throw new Error("no such case");
    return this.sign(this.decisionBody(c));
  }

  /** A manual review resolves: HOLD → ACCEPT or HOLD → REJECT, with a newer revision and the matching guarantee. */
  resolveReview(orderId: string, action: "ACCEPT" | "REJECT"): SignedWebhook {
    const c = this.cases.get(orderId);
    if (!c || c.action !== "HOLD") throw new Error("case is not in review");
    c.action = action;
    c.score = action === "ACCEPT" ? 150 : 910;
    c.reason = `SIGNIFYD_REVIEW_${action}`;
    c.guarantee = this.guaranteeFor(action);
    c.decidedAt = this.tick();
    return this.decisionWebhook(orderId);
  }

  /** A guarantee claim is decided. Terminal: a decided claim cannot be decided again. */
  decideClaim(claimId: string, status: "WON" | "LOST"): SignedWebhook {
    const claim = this.claims.get(claimId);
    if (!claim || claim.status !== "PENDING") throw new Error("claim is not open");
    claim.status = "CLOSED";
    claim.disposition = status === "WON" ? "APPROVED" : "DECLINED";
    claim.updatedAt = this.tick();
    const updatedAt = new Date(claim.updatedAt).toISOString();
    return this.sign({
      orderId: claim.orderId,
      updatedAt,
      chargebackCaseSummary: {
        claimSummary: { signifydClaimId: claim.signifydClaimId, status: claim.status, disposition: claim.disposition, updatedAt },
      },
    });
  }
}
