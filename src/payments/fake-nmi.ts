import { createHash, createHmac } from "node:crypto";
import { fromMinor, subtractMinor } from "../money/money.ts";
import { parseAmount } from "./gateway-wire.ts";
import type { Amount } from "./port.ts";

type Transaction = {
  id: string; orderId: string; type: "auth" | "sale" | "capture" | "refund"; amount: Amount;
  state: "pendingsettlement" | "pending" | "canceled" | "complete"; remaining: bigint;
  batch?: string; date?: string;
};
const refused = () => new Response("response=3");
const approved = (id: string, extra = "") => new Response("response=1&transactionid=" + id + extra);

export class FakeNmi {
  #securityKey: string;
  #signingKey: string;
  #transactions = new Map<string, Transaction>();
  #tokens = new Set<string>();
  #vault = new Map<string, { initialTransactionId: string; billingMethod?: string }>();
  timeoutNext = false;
  malformedNext = false;
  writes = 0;

  constructor(securityKey: string, signingKey: string) {
    this.#securityKey = securityKey;
    this.#signingKey = signingKey;
  }

  signWebhook(rawBody: string | Buffer, nonce: string) {
    return "t=" + nonce + ",s=" + createHmac("sha256", this.#signingKey).update(nonce + ".").update(rawBody).digest("hex");
  }

  settle(id: string, batch = "1", date = new Date()) {
    const t = this.#transactions.get(id);
    if (t?.state !== "pendingsettlement" || !/^\d+$/.test(batch)) throw new Error("Cannot settle");
    t.state = "complete";
    t.batch = batch;
    t.date = date.toISOString().slice(0, 19).replaceAll(/[-:T]/g, "");
  }

  #write(f: Record<string, string>): Response {
    const { type, orderid: orderId, currency, transactionid, stored_credential_indicator: indicator } = f;
    const id = String(100000 + this.#transactions.size);
    const t = this.#transactions.get(transactionid);
    if (type !== "sale" && type !== "auth" && ("stored_credential_indicator" in f || "billing_method" in f)) return refused();
    if (type === "void") {
      if (!t || (t.state !== "pending" && t.state !== "pendingsettlement") || t.type === "refund") return refused();
      t.state = "canceled";
      return approved(t.id, "&currency=" + t.amount.currency);
    }
    const amount = parseAmount(f.amount, currency);
    if (amount.minor <= 0n || fromMinor(amount.minor, currency) !== f.amount) return refused();
    if (type === "sale" || type === "auth") {
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(orderId ?? "") || f.dup_seconds !== "120" ||
          [...this.#transactions.values()].some(x => x.orderId === orderId)) return refused();
      let extra = "";
      if ("billing_method" in f && !["recurring", "installment"].includes(f.billing_method)) return refused();
      if ("customer_vault_id" in f) {
        const v = this.#vault.get(f.customer_vault_id);
        if (!v || indicator !== "used" || !["merchant", "customer"].includes(f.initiated_by) ||
            "payment_token" in f || "customer_vault" in f || v.initialTransactionId !== f.initial_transaction_id ||
            v.billingMethod !== f.billing_method) return refused();
      } else {
        if (f.initiated_by !== "customer" || !f.payment_token || "initial_transaction_id" in f) return refused();
        const digest = createHash("sha256").update(f.payment_token).digest("hex");
        if (this.#tokens.has(digest)) return refused();
        if ("customer_vault" in f || "stored_credential_indicator" in f || "billing_method" in f) {
          if (f.customer_vault !== "add_customer" || indicator !== "stored") return refused();
          this.#vault.set("v" + id, { initialTransactionId: id, billingMethod: f.billing_method });
          extra = "&customer_vault_id=v" + id;
        }
        this.#tokens.add(digest);
      }
      this.#transactions.set(id, { id, type, orderId, amount, remaining: amount.minor,
        state: type === "auth" ? "pending" : "pendingsettlement" });
      return approved(id, extra);
    }
    if (!t || currency !== t.amount.currency || amount.minor > t.remaining) return refused();
    if (type === "capture" && t.state === "pending") {
      t.state = "pendingsettlement";
      t.type = "capture";
      t.amount = amount;
      t.remaining = amount.minor;
      return approved(t.id);
    }
    if (type === "refund" && t.state === "complete" && t.type !== "refund") {
      t.remaining = subtractMinor(t.remaining, amount.minor);
      this.#transactions.set(id, { id, type, orderId: t.orderId, amount, remaining: 0n, state: "pendingsettlement" });
      return approved(id);
    }
    return refused();
  }

  #query(f: Record<string, string>) {
    const types = f.action_type?.split(",");
    if (!f.transaction_id && !f.order_id && (!types || f.condition !== "complete" || (!f.batch_id && !(f.start_date && f.end_date)))) return refused();
    let xml = '<?xml version="1.0" encoding="UTF-8"?><nm_response>';
    for (const t of this.#transactions.values()) {
      if (f.transaction_id && f.transaction_id !== t.id) continue;
      if (f.order_id && f.order_id !== t.orderId) continue;
      if (f.condition && t.state !== f.condition) continue;
      if (types && !types.includes(t.type)) continue;
      if (f.batch_id && t.batch !== f.batch_id) continue;
      if (f.start_date && (!t.date || t.date < f.start_date || t.date > f.end_date)) continue;
      xml += `<transaction><transaction_id>${t.id}</transaction_id><order_id>${t.orderId}</order_id>
        <condition>${t.state}</condition><currency>${t.amount.currency}</currency>
        <action><action_type>${t.type}</action_type><success>1</success><amount>${fromMinor(t.amount.minor, t.amount.currency)}</amount>
        <batch_id>${t.batch ?? ""}</batch_id><date>${t.date ?? ""}</date></action></transaction>`;
    }
    return new Response(xml + "</nm_response>");
  }

  fetch: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (init?.method !== "POST" || typeof init.body !== "string" ||
        new Headers(init.headers).get("content-type") !== "application/x-www-form-urlencoded") return refused();
    const form = new URLSearchParams(init.body);
    if (new Set(form.keys()).size !== form.size || !this.#securityKey || form.get("security_key") !== this.#securityKey)
      return new Response(null, { status: 401 });
    const f = Object.fromEntries(form);
    let response: Response;
    if (path === "/api/transact.php") {
      this.writes++;
      try { response = this.#write(f); } catch { return refused(); }
    } else if (path === "/api/query.php") response = this.#query(f);
    else return refused();
    if (this.timeoutNext) {
      this.timeoutNext = false;
      throw new DOMException("Lost response", "TimeoutError");
    }
    if (this.malformedNext) {
      this.malformedNext = false;
      return new Response("malformed");
    }
    return response;
  };
}
