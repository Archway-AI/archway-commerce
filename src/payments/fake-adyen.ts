// An in-process stand-in for Adyen's Checkout v71 API, its Standard webhooks and its Settlement details report, for tests only. It is a real
// HTTP server on a loopback port speaking the wire shapes the adapter uses (/sessions, /payments, /payments/details, /payments/{psp}/captures,
// /cancels, /refunds), and it keeps the state and call order a real account would: an API key, Idempotency-Key replay (same key and body: the
// first answer; same key, other body: 422), one capture per authorisation, no refund above what was captured, and no stored-method session
// without a shopperReference. Its notification signer is written here from Adyen's HmacValidator (the eight NotificationRequestItem fields
// joined with `:`, nothing escaped), apart from the verifier, so a test that passes proves the two agree.
//
// Nothing here touches tools/fake-stripe/**, and nothing here is reachable outside 127.0.0.1.
import { createHash, createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { numberAsMinor, subtractMinor, sumMinor } from "../money/money.ts";

type WireAmount = { value: number; currency: string };
/** `sessionResult`: what Adyen appends to the shopper's return once the session ends; GET /sessions/{id} (v71) needs it back. */
type FakeSession = { id: string; sessionData: string; amount: WireAmount; reference: string; merchantAccount: string; status: string; store: boolean; manualCapture: boolean;
  captureDelayHours: number | null; sessionResult: string | null; shopperReference: string | null };
type FakePayment = {
  psp: string; amount: WireAmount; reference: string; merchantAccount: string; state: "authorised" | "captured" | "cancelled";
  captures: string[]; refunds: bigint[]; shopperReference: string | null; manualCapture: boolean;
};
/** One request as it arrived: `url` is the full request target (query included), `headers` every header, `raw` the exact body bytes. */
export type FakeAdyenRequest = { method: string; path: string; url: string; headers: Record<string, string>; raw: string; idempotencyKey: string | null; apiKey: boolean;
  body: Record<string, unknown> | null };
export type FakeFault = { status: number; body?: unknown } | { hangMs: number } | { malformed: true };
export type FakeMitOutcome = { resultCode: string; refusalReasonCode?: string };
export type NotificationInput = {
  eventCode: string; pspReference: string; originalReference?: string; merchantReference?: string; amount?: WireAmount;
  success?: boolean; eventDate?: string; additionalData?: Record<string, string>; merchantAccountCode?: string;
};
export type SettlementLine = {
  account?: string; merchantAccount?: string; batchNumber: number; journalType: string; pspReference: string; modificationReference?: string;
  grossCurrency: string; grossDebit?: string; grossCredit?: string; netCurrency: string; netDebit?: string; netCredit?: string;
  commission?: string; markup?: string; schemeFees?: string; interchange?: string; exchangeRate?: string; bookingDate: string;
};

type FakeDefense = { status: "open" | "expired" | "defended"; retrieved: boolean; documents: Map<string, string> };

export class FakeAdyen {
  readonly disputes = new Map<string, FakeDefense>();
  seedDispute(id: string, status: FakeDefense["status"] = "open") {
    this.disputes.set(id, { status, retrieved: false, documents: new Map() });
  }

  readonly apiKey: string;
  readonly merchantAccount: string;
  readonly hmacKeyHex: string;
  readonly sessions = new Map<string, FakeSession>();
  readonly payments = new Map<string, FakePayment>();
  /** Stored methods by `${shopperReference}/${storedPaymentMethodId}`, each with the network transaction reference of its first use. */
  readonly tokens = new Map<string, { networkTxReference: string }>();
  readonly requests: FakeAdyenRequest[] = [];
  /** The next answer to a matching path, used once: a status, a stall longer than the client's deadline, or a body that is not JSON. */
  readonly faults: { path: RegExp; fault: FakeFault }[] = [];
  /** How the next merchant-initiated /payments calls answer, in order; Authorised once the list is empty. */
  readonly mitOutcomes: FakeMitOutcome[] = [];
  /** How the next /payments/details calls answer, in order; Authorised once the list is empty. */
  readonly detailsOutcomes: string[] = [];
  #server: Server | null = null;
  #origin = "";
  #counter = 0;
  readonly #idempotency = new Map<string, { digest: string; status: number; body: unknown }>();

  constructor(opts: { apiKey?: string; merchantAccount?: string; hmacKeyHex?: string } = {}) {
    this.apiKey = opts.apiKey ?? "AQE_fake_adyen_api_key";
    this.merchantAccount = opts.merchantAccount ?? "ArchwayTestEU";
    this.hmacKeyHex = opts.hmacKeyHex ?? "44782DEF547AAA06C910C43932B1EB0C71FC68D9D0C057550C48EC2ACF6BA056";
  }

  /** The loopback origin plus /v71, for adyenGateway's testEndpoint. */
  get endpoint() { return `${this.#origin}/v71`; }

  async start(): Promise<this> {
    this.#server = createServer((req, res) => { void this.#handle(req, res); });
    await new Promise<void>((resolve) => this.#server!.listen(0, "127.0.0.1", resolve));
    this.#origin = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  #id(prefix: string) { return `${prefix}${String(++this.#counter).padStart(16 - prefix.length, "0")}`; }

  async #handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const path = (req.url ?? "").replace(/^\/v71/, "");
    let body: Record<string, unknown> | null = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
    const idempotencyKey = (req.headers["idempotency-key"] as string | undefined) ?? null;
    const headers = Object.fromEntries(Object.entries(req.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(", ") : String(value ?? "")]));
    this.requests.push({ method: req.method ?? "", path, url: req.url ?? "", headers, raw, idempotencyKey, apiKey: req.headers["x-api-key"] === this.apiKey, body });
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (req.headers["x-api-key"] !== this.apiKey) return send(401, { status: 401, errorCode: "000", message: "HTTP Status Response - Unauthorized", errorType: "security" });
    if (req.method === "POST" && (path.endsWith("/captures") || path.endsWith("/cancels")) && (!idempotencyKey || idempotencyKey.length > 64))
      return send(422, { status: 422, errorCode: "14_030", message: "Missing idempotency key" });
    const faultAt = this.faults.findIndex((f) => f.path.test(path));
    if (faultAt >= 0) {
      const [{ fault }] = this.faults.splice(faultAt, 1);
      if ("hangMs" in fault) {
        // The request is processed (as Adyen would) but the answer comes too late for the client.
        const answer = this.#route(req.method ?? "", path, body);
        if (idempotencyKey) this.#idempotency.set(idempotencyKey, { digest: this.#digest(req.method, path, raw), ...answer });
        await new Promise((resolve) => setTimeout(resolve, fault.hangMs));
        if (!res.destroyed) send(answer.status, answer.body);
        return;
      }
      if ("malformed" in fault) { res.writeHead(200, { "content-type": "application/json" }); return res.end("{not json"); }
      return send(fault.status, fault.body ?? { status: fault.status, errorCode: "905", message: "fault", errorType: "configuration" });
    }
    if (idempotencyKey) {
      const digest = this.#digest(req.method, path, raw);
      const seen = this.#idempotency.get(idempotencyKey);
      if (seen && seen.digest !== digest) return send(422, { status: 422, errorCode: "704", message: "request already processed or in progress", errorType: "validation" });
      if (seen) return send(seen.status, seen.body);
      const answer = this.#route(req.method ?? "", path, body);
      this.#idempotency.set(idempotencyKey, { digest, ...answer });
      return send(answer.status, answer.body);
    }
    const answer = this.#route(req.method ?? "", path, body);
    return send(answer.status, answer.body);
  }

  #sessionResult(sessionId: string) { return `X3XtfGC7!${createHash("sha256").update(`result:${sessionId}`).digest("base64")}`; }

  #digest(method: string | undefined, path: string, raw: string) { return createHash("sha256").update(`${method} ${path} ${raw}`).digest("hex"); }

  #route(method: string, path: string, body: Record<string, unknown> | null): { status: number; body: unknown } {
    const bad = (message: string) => ({ status: 422, body: { status: 422, errorCode: "14_030", message, errorType: "validation" } });
    const amountOf = (value: unknown): WireAmount | null => {
      const a = value as WireAmount | undefined;
      return a && Number.isSafeInteger(a.value) && a.value > 0 && typeof a.currency === "string" ? { value: a.value, currency: a.currency } : null;
    };
    const session = /^\/sessions\/([^/?]+)(?:\?(.*))?$/.exec(path);
    if (method === "GET" && session) {
      const s = this.sessions.get(decodeURIComponent(session[1]));
      if (!s) return { status: 404, body: { status: 404, errorCode: "000", message: "Not found" } };
      // Checkout v71: the result the shopper's return carried is required, and must be this session's.
      const result = new URLSearchParams(session[2] ?? "").get("sessionResult");
      if (!result) return bad("sessionResult is required");
      if (result !== s.sessionResult) return bad("Invalid sessionResult");
      return { status: 200, body: { id: s.id, status: s.status } };
    }
    if (method !== "POST" || !body) return bad("unsupported request");
    const disputePath = "/ca/services/DisputeService/v30/";
    if (path.startsWith(disputePath)) {
      const action = path.slice(disputePath.length);
      if (body.merchantAccountCode !== this.merchantAccount || typeof body.disputePspReference !== "string") return bad("Invalid dispute account");
      const dispute = this.disputes.get(body.disputePspReference);
      const refuse = (errorMessage: string) => ({ status: 200, body: { disputeServiceResult: { success: false, errorMessage } } });
      if (!dispute) return refuse("Invalid disputePspReference provided.");
      if (dispute.status === "expired") return refuse("Dispute expired.");
      if (dispute.status === "defended") return refuse("Dispute already defended.");
      const disputeServiceResult = { success: true };
      const codes = ["DefenseMaterial", "ProofOfGoodsOrServicesProvided", "TIDorInvoice", "DisclosureAtPointOfInteraction", "CompellingEvidence"];
      if (action === "retrieveApplicableDefenseReasons") {
        dispute.retrieved = true;
        return { status: 200, body: { disputeServiceResult, defenseReasons: [{
          defenseReasonCode: "SupplyDefenseMaterial", satisfied: dispute.documents.size > 0,
          defenseDocumentTypes: codes.map(defenseDocumentTypeCode => ({ defenseDocumentTypeCode, requirementLevel: "OneOrMore",
            available: [...dispute.documents.values()].includes(defenseDocumentTypeCode) })),
        }] } };
      }
      if (!dispute.retrieved) return bad("Missing defense reasons");
      if (action === "supplyDefenseDocument") {
        if (!Array.isArray(body.defenseDocuments) || !body.defenseDocuments.length) return bad("Missing documents");
        for (const doc of body.defenseDocuments) {
          if (!doc || !codes.includes(doc.defenseDocumentTypeCode) || !["application/pdf", "image/jpeg"].includes(doc.contentType)
            || typeof doc.content !== "string" || !doc.content || Buffer.from(doc.content, "base64").toString("base64") !== doc.content
            || dispute.documents.has(doc.content)) return bad("Invalid or duplicate defense document");
          dispute.documents.set(doc.content, doc.defenseDocumentTypeCode);
        }
      } else if (action === "defendDispute") {
        if (!dispute.documents.size || body.defenseReasonCode !== "SupplyDefenseMaterial") return bad("Incomplete defense");
        dispute.status = "defended";
      } else return bad("Unexpected action");
      return { status: 200, body: { disputeServiceResult } };
    }
    if (body.merchantAccount !== undefined && body.merchantAccount !== this.merchantAccount) return { status: 403, body: { status: 403, errorCode: "901", message: "Invalid Merchant Account" } };
    if (path === "/sessions") {
      const amount = amountOf(body.amount);
      if (!amount || typeof body.reference !== "string" || typeof body.returnUrl !== "string") return bad("Required field missing");
      // Adyen refuses to store a payment method without the shopper it belongs to.
      const shopperReference = typeof body.shopperReference === "string" && body.shopperReference ? body.shopperReference : null;
      if (body.storePaymentMethodMode === "enabled" && !shopperReference) return bad("Required field 'shopperReference' is not provided.");
      const s: FakeSession = { id: this.#id("CS"), sessionData: `Ab02b4c0!${createHash("sha256").update(String(this.#counter)).digest("base64")}`,
        amount, reference: body.reference, merchantAccount: this.merchantAccount, status: "active", store: body.storePaymentMethodMode === "enabled",
        manualCapture: (body.additionalData as Record<string, string> | undefined)?.manualCapture === "true",
        captureDelayHours: typeof body.captureDelayHours === "number" ? body.captureDelayHours : null, sessionResult: null, shopperReference };
      if (s.manualCapture && (s.captureDelayHours !== null || JSON.stringify(body.allowedPaymentMethods) !== '["scheme"]'))
        return bad("Invalid manual session");
      this.sessions.set(s.id, s);
      return { status: 201, body: { id: s.id, sessionData: s.sessionData, amount, reference: s.reference, merchantAccount: s.merchantAccount,
        returnUrl: body.returnUrl, expiresAt: new Date(Date.now() + 3_600_000).toISOString() } };
    }
    if (path === "/payments/details") {
      const details = body.details as Record<string, unknown> | undefined;
      if (!details || (typeof details.redirectResult !== "string" && typeof details.threeDSResult !== "string")) return bad("Invalid details");
      const resultCode = this.detailsOutcomes.shift() ?? "Authorised";
      const session = [...this.sessions.values()].find((s) => s.status === "active");
      if (!session) return bad("No active payment");
      if (resultCode === "ChallengeShopper") return { status: 200, body: { resultCode, action: { type: "threeDS2", paymentMethodType: "scheme" } } };
      const psp = this.#id("P");
      if (resultCode === "Authorised") {
        session.status = "completed";
        session.sessionResult = this.#sessionResult(session.id);
        this.payments.set(psp, { psp, amount: session.amount, reference: session.reference, merchantAccount: this.merchantAccount,
          state: session.captureDelayHours === 0 ? "captured" : "authorised", captures: [], refunds: [], shopperReference: null, manualCapture: session.manualCapture });
      } else if (resultCode === "Refused") session.status = "refused";
      return { status: 200, body: { resultCode, pspReference: psp, merchantReference: session.reference, amount: session.amount } };
    }
    if (path === "/payments") {
      const amount = amountOf(body.amount);
      const method = body.paymentMethod as { storedPaymentMethodId?: string } | undefined;
      if (!amount || typeof body.reference !== "string" || typeof body.returnUrl !== "string" || !/^https?:\/\//.test(body.returnUrl)
        || body.shopperInteraction !== "ContAuth" || body.recurringProcessingModel !== "Subscription"
        || typeof body.shopperReference !== "string" || !method?.storedPaymentMethodId) return bad("Not a stored-method ContAuth payment");
      const token = this.tokens.get(`${body.shopperReference}/${method.storedPaymentMethodId}`);
      if (!token) return bad("Unknown stored payment method");
      const outcome = this.mitOutcomes.shift() ?? { resultCode: "Authorised" };
      if (outcome.resultCode === "ChallengeShopper") return { status: 200, body: { resultCode: "ChallengeShopper", merchantReference: body.reference, action: { type: "threeDS2" } } };
      const psp = this.#id("P");
      if (outcome.resultCode === "Refused") {
        return { status: 200, body: { resultCode: "Refused", pspReference: psp, merchantReference: body.reference, refusalReasonCode: outcome.refusalReasonCode ?? "2",
          additionalData: { refusalReasonCode: outcome.refusalReasonCode ?? "2" } } };
      }
      this.payments.set(psp, { psp, amount, reference: body.reference, merchantAccount: this.merchantAccount, shopperReference: body.shopperReference,
        state: body.captureDelayHours === 0 && outcome.resultCode === "Authorised" ? "captured" : "authorised", captures: [], refunds: [], manualCapture: false });
      return { status: 200, body: { resultCode: outcome.resultCode, pspReference: psp, merchantReference: body.reference, amount,
        additionalData: { networkTxReference: token.networkTxReference } } };
    }
    const modification = /^\/payments\/([^/]+)\/(captures|cancels|refunds)$/.exec(path);
    if (modification) {
      const payment = this.payments.get(decodeURIComponent(modification[1]));
      if (!payment) return bad("Original pspReference required for this operation");
      const kind = modification[2];
      const psp = this.#id("M");
      if (kind === "cancels") {
        if (payment.state !== "authorised") return bad("Payment cannot be cancelled");
        payment.state = "cancelled";
        return { status: 201, body: { merchantAccount: this.merchantAccount, paymentPspReference: payment.psp, pspReference: psp, reference: body.reference, status: "received" } };
      }
      const amount = amountOf(body.amount);
      if (!amount || amount.currency !== payment.amount.currency) return bad("Invalid amount");
      if (kind === "captures") {
        if (payment.state !== "authorised" || payment.captures.length || amount.value > payment.amount.value) return bad("Capture not allowed");
        payment.captures.push(psp);
        payment.amount = amount;
        payment.state = "captured";
      } else {
        const asked = numberAsMinor(amount.value);
        if (asked > subtractMinor(numberAsMinor(payment.amount.value), sumMinor(payment.refunds))) return bad("Refund exceeds the captured amount");
        payment.refunds.push(asked);
      }
      return { status: 201, body: { merchantAccount: this.merchantAccount, paymentPspReference: payment.psp, pspReference: psp, reference: body.reference, status: "received", amount } };
    }
    return bad("unsupported request");
  }

  /** A stored method the account already holds, with its network transaction reference. */
  storeToken(shopperReference: string, storedPaymentMethodId: string, networkTxReference = `NTX${++this.#counter}`) {
    this.tokens.set(`${shopperReference}/${storedPaymentMethodId}`, { networkTxReference });
    return { shopperReference, storedPaymentMethodId, networkTxReference };
  }

  /**
   * The shopper completes a session in the Drop-in: Adyen authorises it, stores the method when asked (for the session's own shopperReference),
   * and the AUTHORISATION item follows.
   */
  completeSession(sessionId: string, opts: { storedPaymentMethodId?: string; networkTxReference?: string; eventDate?: string } = {}) {
    const s = this.sessions.get(sessionId);
    if (!s || s.status !== "active") throw new Error("No active session");
    const shopperReference = s.shopperReference;
    s.status = "completed";
    s.sessionResult = this.#sessionResult(s.id);
    const psp = this.#id("P");
    this.payments.set(psp, { psp, amount: s.amount, reference: s.reference, merchantAccount: this.merchantAccount, state: s.captureDelayHours === 0 ? "captured" : "authorised",
      captures: [], refunds: [], shopperReference, manualCapture: s.manualCapture });
    const additionalData: Record<string, string> = { checkoutSessionId: s.id, cardSummary: "1111", expiryDate: "03/2030", authCode: "123456" };
    if (s.store && shopperReference && opts.storedPaymentMethodId) {
      const token = this.storeToken(shopperReference, opts.storedPaymentMethodId, opts.networkTxReference);
      Object.assign(additionalData, { shopperReference: token.shopperReference, "tokenization.storedPaymentMethodId": token.storedPaymentMethodId,
        "recurring.recurringDetailReference": token.storedPaymentMethodId, networkTxReference: token.networkTxReference });
    }
    return { pspReference: psp, sessionResult: s.sessionResult!, item: this.notification({ eventCode: "AUTHORISATION", pspReference: psp, merchantReference: s.reference, amount: s.amount,
      eventDate: opts.eventDate, additionalData }) };
  }

  /** The signed AUTHORISATION item Adyen sends for a payment a session's /payments/details authorised (a redirect 3DS return). */
  authorisation(psp: string): Record<string, unknown> {
    const p = this.payments.get(psp);
    const session = p && [...this.sessions.values()].find((s) => s.reference === p.reference);
    if (!p || !session) throw new Error("No such session payment");
    return this.notification({ eventCode: "AUTHORISATION", pspReference: psp, merchantReference: p.reference, amount: p.amount,
      additionalData: { checkoutSessionId: session.id } });
  }

  /** The sessionResult a completed session's return carries. */
  sessionResultOf(sessionId: string): string | null { return this.sessions.get(sessionId)?.sessionResult ?? null; }

  /** Adyen's notification signature, as its HmacValidator computes it: the eight fields joined with `:` (nothing escaped), HMAC-SHA256, base64. */
  sign(item: Record<string, unknown>): string {
    const amount = (item.amount ?? {}) as { value?: unknown; currency?: unknown };
    const fields = [item.pspReference, item.originalReference, item.merchantAccountCode, item.merchantReference, amount.value, amount.currency, item.eventCode, item.success];
    const payload = fields.map((f) => (f === undefined || f === null ? "" : String(f))).join(":");
    // The same strict key as the server's validator: Buffer.from(…, "hex") would silently drop a stray or odd character.
    if (!/^(?:[0-9a-fA-F]{2})+$/.test(this.hmacKeyHex)) throw new Error("FakeAdyen HMAC key must be hex");
    return createHmac("sha256", Buffer.from(this.hmacKeyHex, "hex")).update(payload, "utf8").digest("base64");
  }

  /** One signed NotificationRequestItem. */
  notification(n: NotificationInput): Record<string, unknown> {
    const item: Record<string, unknown> = {
      pspReference: n.pspReference, originalReference: n.originalReference, merchantAccountCode: n.merchantAccountCode ?? this.merchantAccount,
      merchantReference: n.merchantReference ?? "", amount: n.amount ?? { value: 0, currency: "EUR" }, eventCode: n.eventCode,
      success: n.success === false ? "false" : "true", eventDate: n.eventDate ?? new Date().toISOString(), paymentMethod: "visa",
      reason: n.eventCode === "AUTHORISATION" ? "123456:1111:03/2030" : "",
    };
    if (item.originalReference === undefined) delete item.originalReference;
    item.additionalData = { ...(n.additionalData ?? {}), hmacSignature: this.sign(item) };
    return item;
  }

  /** A Standard webhook body: `{ live, notificationItems: [{ NotificationRequestItem }] }`. */
  batch(items: Record<string, unknown>[], live = false): string {
    return JSON.stringify({ live: String(live), notificationItems: items.map((NotificationRequestItem) => ({ NotificationRequestItem })) });
  }

  /** A Settlement details report as Adyen's CSV, with its official column names. */
  settlementReport(lines: SettlementLine[]): string {
    const header = ["Company Account", "Merchant Account", "Psp Reference", "Merchant Reference", "Payment Method", "Creation Date", "TimeZone", "Type",
      "Modification Reference", "Gross Currency", "Gross Debit (GC)", "Gross Credit (GC)", "Exchange Rate", "Net Currency", "Net Debit (NC)", "Net Credit (NC)",
      "Commission (NC)", "Markup (NC)", "Scheme Fees (NC)", "Interchange (NC)", "Batch Number"];
    const cell = (value: string | number | undefined) => {
      const s = value === undefined ? "" : String(value);
      return /[",\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
    };
    const rows = lines.map((l) => [l.account ?? "ArchwayCompany", l.merchantAccount ?? this.merchantAccount, l.pspReference, "", "visa", l.bookingDate, "UTC",
      l.journalType, l.modificationReference, l.grossCurrency, l.grossDebit, l.grossCredit, l.exchangeRate, l.netCurrency, l.netDebit, l.netCredit,
      l.commission, l.markup, l.schemeFees, l.interchange, l.batchNumber].map(cell).join(","));
    return [header.join(","), ...rows].join("\n") + "\n";
  }
}
