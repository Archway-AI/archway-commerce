// FakeNoFraud: an offline, stateful transport double for the NoFraud adapter (ADR §5.1 wire contracts). It serves the sandbox host only
// (production requests are refused), takes the API token in the body or the status path, enforces decimal amounts and one transaction per
// invoice, scores pass / review / fail / fraud deterministically, resolves reviews (review → pass, review → fail), signs webhooks, and injects
// timeouts, lost responses, HTTP failures and malformed bodies. No socket is opened.
import { toMinor } from "../money/money.ts";
import type { Transport } from "./http.ts";
import { NOFRAUD_HOSTS, NOFRAUD_PATHS, NOFRAUD_SIGNATURE_HEADER, noFraudSignature } from "./nofraud-adapter.ts";

type Json = Record<string, unknown>;
export type NoFraudVerdict = "pass" | "review" | "fail" | "fraud";
export type FakeNoFraudFault = number | "timeout" | "lose_response" | "malformed";
type Transaction = { id: string; invoice: string; decision: NoFraudVerdict; updatedAt: number; cancelled: boolean };

function hang(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (!signal) return;
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}
const json = (status: number, body?: object) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export class FakeNoFraud {
  readonly apiKey: string;
  readonly webhookSecret: string;
  now = Date.UTC(2026, 11, 1, 12);
  failNext?: FakeNoFraudFault;
  /** Scripted decisions by invoice. Unscripted: email containing "+review", "+fail" or "+fraud" picks that verdict, else "pass". */
  readonly script = new Map<string, NoFraudVerdict>();
  readonly transactions = new Map<string, Transaction>();
  readonly requests: { method: string; path: string; body: Json | null }[] = [];
  calls = 0;
  private seq = 0;

  constructor(apiKey = "fake-nofraud-token", webhookSecret = "fake-nofraud-webhook-secret") {
    this.apiKey = apiKey;
    this.webhookSecret = webhookSecret;
  }

  readonly transport: Transport = async (url, init) => {
    this.calls++;
    const fault = this.failNext;
    this.failNext = undefined;
    if (!url.startsWith(NOFRAUD_HOSTS.sandbox + "/") || init.redirect !== "error") return json(421);
    if (fault === "timeout") return hang(init.signal);
    if (typeof fault === "number") return json(fault);
    const path = url.slice(NOFRAUD_HOSTS.sandbox.length);
    let body: Json | null = null;
    if (init.method === "POST") {
      if (new Headers(init.headers).get("content-type") !== "application/json") return json(415);
      try { body = JSON.parse(String(init.body)); } catch { return json(400, { Errors: ["invalid JSON"] }); }
    } else if (init.method !== "GET") return json(405);
    this.requests.push({ method: String(init.method), path, body });
    const [status, result] = this.route(String(init.method), path, body);
    if (fault === "lose_response") return hang(init.signal);
    if (fault === "malformed" && status === 200) return json(200, { id: 42 });
    return json(status, result);
  };

  private route(method: string, path: string, body: Json | null): [number, object | undefined] {
    if (method === "GET") {
      const prefix = NOFRAUD_PATHS.status("", "").replace(/\/+$/, "");
      if (!path.startsWith(prefix + "/")) return [404, undefined];
      const [token, invoice] = path.slice(prefix.length + 1).split("/").map(decodeURIComponent);
      if (token !== this.apiKey) return [403, undefined];
      const t = [...this.transactions.values()].find(x => x.invoice === invoice);
      return t ? [200, { id: t.id, decision: t.decision, updated_at: new Date(t.updatedAt).toISOString() }] : [404, undefined];
    }
    const b = body!;
    if (b["nf-token"] !== this.apiKey) return [403, { Errors: ["invalid token"] }];
    if (path === NOFRAUD_PATHS.transactions) {
      const invoice = String(((b.order ?? {}) as Json).invoiceNumber ?? "");
      if (!invoice) return [400, { Errors: ["order.invoiceNumber is required"] }];
      const code = String(b.currency_code ?? "");
      try {
        toMinor(String(b.amount), code);
        for (const line of (b.lineItems ?? []) as Json[]) toMinor(String(line.price), code);
      } catch { return [400, { Errors: ["invalid amount"] }]; }
      if (!Array.isArray(b.lineItems) || !b.lineItems.length) return [400, { Errors: ["lineItems is required"] }];
      const existing = [...this.transactions.values()].find(x => x.invoice === invoice);
      if (existing) return [200, { id: existing.id, decision: existing.decision }];
      const email = String(((b.customer ?? {}) as Json).email ?? "");
      const decision: NoFraudVerdict = this.script.get(invoice) ??
        (email.includes("+fraud") ? "fraud" : email.includes("+fail") ? "fail" : email.includes("+review") ? "review" : "pass");
      const t: Transaction = { id: `nf_${++this.seq}`, invoice, decision, updatedAt: (this.now += 1000), cancelled: false };
      this.transactions.set(t.id, t);
      return [200, { id: t.id, decision }];
    }
    if (path === NOFRAUD_PATHS.cancel) {
      const t = [...this.transactions.values()].find(x => x.invoice === b.invoice_number);
      if (!t) return [404, undefined];
      t.cancelled = true;
      return [200, { success: true }];
    }
    return [404, undefined];
  }

  sign(body: object, secret = this.webhookSecret) {
    const rawBody = JSON.stringify(body);
    return { rawBody, headers: { [NOFRAUD_SIGNATURE_HEADER]: noFraudSignature(secret, rawBody), "Content-Type": "application/json" } };
  }

  /** The transaction's current state as a signed webhook. */
  webhook(invoice: string) {
    const t = [...this.transactions.values()].find(x => x.invoice === invoice);
    if (!t) throw new Error("no such transaction");
    return this.sign({ transaction_id: t.id, invoice_number: t.invoice, decision: t.decision, updated_at: new Date(t.updatedAt).toISOString() });
  }

  /** A review resolves to pass or fail, with a newer revision. */
  resolveReview(invoice: string, decision: "pass" | "fail") {
    const t = [...this.transactions.values()].find(x => x.invoice === invoice);
    if (!t || t.decision !== "review") throw new Error("transaction is not in review");
    t.decision = decision;
    t.updatedAt = this.now += 1000;
    return this.webhook(invoice);
  }
}
