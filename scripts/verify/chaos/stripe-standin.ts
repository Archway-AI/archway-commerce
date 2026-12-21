// The local Stripe API stand-in of `pnpm verify chaos`: an HTTPS server on 127.0.0.1 with a throwaway certificate for api.stripe.com, which the real
// stripe-node SDK in the engine reaches through stripe-redirect.ts and a Toxiproxy listener. It answers the few endpoints checkout and refunds call,
// and it keeps Stripe's idempotency rule: a request with an Idempotency-Key it has seen gets the first answer again and makes nothing new. It counts
// effective operations per key, so a scenario can assert "at most one charge or refund per key" from what the provider saw.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import { join } from "node:path";

export type Seen = { method: string; path: string; key?: string; at: number; replayed: boolean };
type Obj = Record<string, unknown> & { id: string };
type Answer = { status: number; body: unknown };

const id = (prefix: string) => `${prefix}_chaos${randomBytes(9).toString("hex")}`;
const now = () => Math.floor(Date.now() / 1000);

/** Parses Stripe's form encoding (a[b][c]=v) into nested objects; numbers stay strings, as Stripe receives them. */
export function parseForm(body: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [rawKey, value] of new URLSearchParams(body)) {
    const parts = rawKey.replace(/\]/g, "").split("[");
    let node = out as Record<string, unknown>;
    parts.forEach((part, i) => {
      if (i === parts.length - 1) node[part] = value;
      else node = (node[part] ??= {}) as Record<string, unknown>;
    });
  }
  return out;
}

export class StripeStandIn {
  readonly seen: Seen[] = [];
  readonly intents = new Map<string, Obj>();
  readonly refunds = new Map<string, Obj>();
  /** Effective (non-replayed) writes per idempotency key. */
  readonly effectiveByKey = new Map<string, number>();
  private byKey = new Map<string, Answer>();
  private server!: Server;
  port = 0;

  readonly certFile: string;
  private constructor(certFile: string) {
    this.certFile = certFile;
  }

  /** A stand-in with a fresh self-signed certificate for api.stripe.com in `dir`. */
  static async start(dir: string): Promise<StripeStandIn> {
    mkdirSync(dir, { recursive: true });
    const cert = join(dir, "stripe-standin-cert.pem");
    const key = join(dir, "stripe-standin-key.pem");
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=api.stripe.com",
      "-addext", "subjectAltName=DNS:api.stripe.com,DNS:files.stripe.com,DNS:connect.stripe.com"], { stdio: "ignore" });
    const s = new StripeStandIn(cert);
    s.server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        const answer = s.handle(req.method ?? "GET", req.url ?? "/", body, req.headers["idempotency-key"] as string | undefined);
        res.writeHead(answer.status, { "content-type": "application/json", "request-id": id("req") });
        res.end(JSON.stringify(answer.body));
      });
    });
    s.server.keepAliveTimeout = 60_000;
    await new Promise<void>((r) => s.server.listen(0, "127.0.0.1", r));
    s.port = (s.server.address() as { port: number }).port;
    return s;
  }

  stop() {
    return new Promise<void>((r) => { this.server.closeAllConnections(); this.server.close(() => r()); });
  }

  /** Writes per kind (POST path pattern) that were effective, i.e. not an idempotent replay. */
  effective(kind: RegExp): Seen[] {
    return this.seen.filter((s) => s.method === "POST" && kind.test(s.path) && !s.replayed);
  }

  /** POSTs to `kind` that carried no Idempotency-Key. */
  unkeyed(kind: RegExp): Seen[] {
    return this.seen.filter((s) => s.method === "POST" && kind.test(s.path) && !s.key);
  }

  private handle(method: string, url: string, body: string, key: string | undefined): Answer {
    const path = url.split("?")[0];
    if (method === "POST" && key && this.byKey.has(key)) {
      this.seen.push({ method, path, key, at: Date.now(), replayed: true });
      return this.byKey.get(key)!;
    }
    this.seen.push({ method, path, key, at: Date.now(), replayed: false });
    const answer = this.route(method, path, url, parseForm(body));
    if (method === "POST" && key) {
      this.byKey.set(key, answer);
      this.effectiveByKey.set(key, (this.effectiveByKey.get(key) ?? 0) + 1);
    }
    return answer;
  }

  private route(method: string, path: string, url: string, form: Record<string, unknown>): Answer {
    const notFound = { status: 404, body: { error: { type: "invalid_request_error", code: "resource_missing", message: `stand-in: no ${method} ${path}` } } };
    let m: RegExpMatchArray | null;
    if (method === "POST" && path === "/v1/payment_intents") {
      const confirm = form.confirm === "true";
      const manual = form.capture_method === "manual";
      const pi: Obj = {
        id: id("pi"), object: "payment_intent", amount: Number(form.amount), amount_received: confirm && !manual ? Number(form.amount) : 0, currency: form.currency,
        status: confirm ? (manual ? "requires_capture" : "succeeded") : "requires_payment_method", capture_method: form.capture_method ?? "automatic",
        metadata: form.metadata ?? {}, client_secret: `${id("pi")}_secret_${randomBytes(6).toString("hex")}`, created: now(), livemode: false,
        latest_charge: confirm ? id("ch") : null, payment_method: form.payment_method ?? null,
      };
      this.intents.set(pi.id, pi);
      return { status: 200, body: pi };
    }
    if ((m = path.match(/^\/v1\/payment_intents\/(pi_[A-Za-z0-9]+)(?:\/(confirm|capture|cancel))?$/))) {
      const pi = this.intents.get(m[1]);
      if (!pi) return notFound;
      if (method === "GET" && !m[2]) return { status: 200, body: pi };
      if (method === "POST" && m[2] === "confirm") Object.assign(pi, { status: pi.capture_method === "manual" ? "requires_capture" : "succeeded", latest_charge: id("ch"), amount_received: pi.capture_method === "manual" ? 0 : pi.amount });
      else if (method === "POST" && m[2] === "capture") Object.assign(pi, { status: "succeeded", amount_received: Number(form.amount_to_capture ?? pi.amount) });
      else if (method === "POST" && m[2] === "cancel") Object.assign(pi, { status: "canceled" });
      else if (method === "POST" && !m[2]) Object.assign(pi, form);
      return { status: 200, body: pi };
    }
    if (method === "GET" && path === "/v1/payment_intents/search") {
      const attempt = /attempt_id'\]:'([0-9a-f-]+)'/i.exec(decodeURIComponent(url))?.[1];
      const data = [...this.intents.values()].filter((p) => (p.metadata as Record<string, string>)?.attempt_id === attempt);
      return { status: 200, body: { object: "search_result", data, has_more: false, url: path } };
    }
    if (method === "POST" && path === "/v1/refunds") {
      const pi = this.intents.get(String(form.payment_intent ?? ""));
      if (!pi) return notFound;
      const refund: Obj = { id: id("re"), object: "refund", amount: Number(form.amount ?? pi.amount), currency: pi.currency, payment_intent: pi.id, status: "succeeded", metadata: form.metadata ?? {}, created: now() };
      this.refunds.set(refund.id, refund);
      return { status: 200, body: refund };
    }
    if (method === "GET" && path === "/v1/refunds") {
      const pi = new URL(url, "https://x").searchParams.get("payment_intent");
      return { status: 200, body: { object: "list", data: [...this.refunds.values()].filter((r) => !pi || r.payment_intent === pi), has_more: false, url: path } };
    }
    if (method === "GET" && (m = path.match(/^\/v1\/refunds\/(re_[A-Za-z0-9]+)$/))) return this.refunds.get(m[1]) ? { status: 200, body: this.refunds.get(m[1]) } : notFound;
    if (method === "GET" && ["/v1/charges", "/v1/disputes"].includes(path)) return { status: 200, body: { object: "list", data: [], has_more: false, url: path } };
    return notFound;
  }
}
