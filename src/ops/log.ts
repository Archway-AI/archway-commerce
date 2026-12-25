// Structured logging in one small module: one JSON object per line, no dependency.
//
// What reaches a log line is cleaned first. A field whose name sounds secret is replaced, an email address anywhere in a
// string is masked, and tokens, keys and client secrets that appear inside a string are cut out. Real error messages and
// stacks are logged here, server-side, and never go into a response (see src/ops/http.ts).
import { AsyncLocalStorage } from "node:async_hooks";

export type Level = "info" | "warn" | "error";
export type Fields = Record<string, unknown>;
export type Sink = (line: string, level: Level) => void;

/** Who a log line belongs to. Set once per request; the webhook and outbox code adds to it as it learns more. */
export type RequestScope = { requestId: string; orgId?: string };
const scope = new AsyncLocalStorage<RequestScope>();
export const runInScope = <T>(value: RequestScope, run: () => T): T => scope.run(value, run);
export const currentScope = (): RequestScope | undefined => scope.getStore();
/** Records the org on the current request, so every line it writes from here on carries it. */
export function setOrgId(orgId: string): void {
  const current = scope.getStore();
  if (current) current.orgId = orgId;
}

let sink: Sink = (line, level) => (level === "error" ? process.stderr : process.stdout).write(`${line}\n`);
/** Replaces where lines go (tests). Returns a function that puts the previous destination back. */
export function setLogSink(next: Sink): () => void {
  const previous = sink;
  sink = next;
  return () => { sink = previous; };
}

// ---- cleaning -------------------------------------------------------------------------------

const EMAIL = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9])[A-Za-z0-9-]*((?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/g;
/** `shopper@example.com` -> `s***@e***.com`: enough to tell two customers apart in a log, not enough to contact one. */
export const maskEmail = (email: string): string => email.replace(EMAIL, (_all, first, domainFirst, rest: string) => `${first}***@${domainFirst}***.${rest.split(".").at(-1)}`);

const GATEWAY_FIELD = /^(?:(?:nmi|authorizenet)[._])?(?:security_?key|tokenization_?key|webhook_?signing_?key|api_?login_?id|transaction_?key|client_?key|signature_?key|dataValue|opaqueData|payment_token|merchantAuthentication)$|^(?:nmi|authorizenet)[._]environment$|^X-ANET-Signature$/i;
const SECRET_FIELD = /^(?:zonos[._](?:account_?number|environment)|accountNumber)$|authorization|cookie|password|passwd|secret|token|api[-_]?key|private[-_]?key|signature|sec[-_]hmac|card|cvc|cvv|^key$|cartkey|[-_]key$|(?:^|[-_])pan$|security[-_]?code|exp[-_]?(?:month|year)|phone|(?:first|last)[-_]?name/i;
const SECRET_IN_TEXT: [RegExp, string | ((match: string) => string)][] = [
  [/\bBearer\s+[^\s,;"']+/gi, "Bearer [redacted]"],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, "Basic [redacted]"],
  [/\b((?:(?:nmi|authorizenet)[._])?(?:security_?key|tokenization_?key|webhook_?signing_?key|api_?login_?id|transaction_?key|client_?key|signature_?key|dataValue|payment_token)|(?:nmi|authorizenet)[._]environment|X-ANET-Signature)(["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;]+)/gi, "$1$2[redacted]"],
  [/\b(Webhook-Signature["']?\s*[:=]\s*)t=[^,\s]+,\s*s=[0-9a-f]+/gi, "$1[redacted]"],
  [/(\bmerchantAuthentication["']?\s*:\s*\{\s*["']?name["']?\s*:\s*)"(?:\\.|[^"\\])*"/gi, "$1[redacted]"],
  [/\b(ZONOS_(?:API_TOKEN|ACCOUNT_NUMBER|ENVIRONMENT)|zonos\.(?:accountNumber|environment)|apiToken|accountNumber|credentialToken)(["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;]+)/gi, "$1$2[redacted]"],
  // Carrier credentials in error text, including serialized settings, query parameters and HTTP headers.
  [/\b((?:shipengine|easypost|shipbob|shipstation|archwayManaged)(?:ApiKey|ApiSecret|WebhookSecret|WebhookToken|Token)|API-Key|X-(?:Hmac|ShipEngine|Archway-Shipping)-Signature|(?:X-)?ShipBob-Signature|Webhook-Signature)(["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;]+)/gi, "$1$2[redacted]"],
  [/\b((?:signifyd|nofraud)[._]?(?:api[-_]?key|webhook[-_]?secret)|X-SIGNIFYD-SEC-HMAC-SHA256|X-NoFraud-Signature)(["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s&,;]+)/gi, "$1$2[redacted]"],
  // NoFraud's status lookup carries the API token as a path segment (src/fraud/nofraud-adapter.ts NOFRAUD_PATHS.status).
  [/(\/status_by_url\/)[^/\s?#"']+/g, "$1[redacted]"],
  [/\b(?:sk|rk|pk)_(?:test|live)_[A-Za-z0-9]+/g, "[redacted]"],
  // A webhook signing secret is base64url (src/events/webhooks.ts signingSecret), so it may hold - as well as _.
  [/\bwhsec_[A-Za-z0-9_-]+/g, "[redacted]"],
  // The credentials Archway issues: admin keys, app client secrets, app access tokens (offline and online), private Storefront tokens, platform
  // keys, and the agent payment tokens it redeems (Stripe shared payment tokens, test vault tokens).
  [/\b(?:cmk|cmss|cmat|cmua|cmpvt|cmplat|spt|vt)_[A-Za-z0-9_-]+/g, "[redacted]"],
  // An agent checkout or order id carries the cart's secret key after the checkout's own id (src/checkout/agent.ts). The id stays, as the correlation; the key goes.
  [/\b(chk|ord)_([0-9a-f]{32})_[A-Za-z0-9_-]+/gi, "$1_$2_[redacted]"],
  // The id part of a Checkout Session secret holds the mode, cs_test_<id>_secret_<token>, so it may hold underscores.
  [/\b(?:pi|seti|cs)_[A-Za-z0-9_]+_secret_[A-Za-z0-9]+/g, "[redacted]"],
  // Resend API keys. A Stripe refund id is re_ plus about 24 characters with no underscore, so the underscore keeps those readable.
  [/\bre_[A-Za-z0-9]{6,}_[A-Za-z0-9_]{16,}/g, "[redacted]"],
  // sig is the signature of an order status link (src/customer/status.ts): the link opens the order page.
  [/\b((?:cart[-_]?)?key|token|secret|password|api[-_]?key|client[-_]secret|access[-_]token|sig)=[^&\s"'#,;]+/gi, "$1=[redacted]"],
  [/\b(?:t=\d+,)?v1=[0-9a-f]{16,}/gi, "[redacted]"],
  // A run of 13 to 19 digits, spaces or dashes that starts and ends on a digit looks like a card number.
  // Match canonical UUIDs first so a UUID whose trailing segments happen to be all decimal digits passing Luhn is preserved.
  [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b\d(?:[ -]?\d){12,18}\b/gi, (m) => (
    m.length === 36 && m[8] === "-" && m[13] === "-" && m[18] === "-" && m[23] === "-"
      ? m
      : (luhn(m.replace(/\D/g, "")) ? "[redacted]" : m)
  )],
  // Drizzle appends the query's parameter values (customer data) to its message.
  // Its values can span lines (an address, a note), so everything after "params:" goes, up to the stack that follows it (a line
  // shaped like "    at fn (file:12:3)"), which the log keeps.
  [/\bparams: [\s\S]*?(?=\n[ \t]+at [^\n]*:\d+:\d+\)?[ \t]*(?:\n|$)|$)/g, "params: [omitted]"],
];

/** The check digit every card number carries. Keeps order ids and timestamps that happen to be long from being hidden. */
export function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1 && (d *= 2) > 9) d -= 9;
    sum += d;
  }
  return sum % 10 === 0;
}

export function cleanText(text: string): string {
  // A Checkout Session id is the only key to its order page, so it is cut out of every line: a structured field, an error message, a path, in
  // a request or a worker, recovery or not (M7). A log line correlates by the internal checkout id instead.
  let out = text.replace(/(?<![A-Za-z0-9])cs_(?:test|live)_[A-Za-z0-9_]+/g, "[redacted]");
  for (const [pattern, replacement] of SECRET_IN_TEXT) out = out.replace(pattern, replacement as string);
  return maskEmail(out);
}

export function clean(value: unknown, key = "", depth = 0): unknown {
  if (GATEWAY_FIELD.test(key) || SECRET_FIELD.test(key)) return value == null ? value : "[redacted]";
  if (typeof value === "string") return cleanText(value);
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Error) return describeError(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return depth > 4 ? "[deep]" : value.map((v) => clean(v, key, depth + 1));
  if (value && typeof value === "object") {
    if (depth > 4) return "[deep]";
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v, k, depth + 1)]));
  }
  return value;
}

/** The message, stack and (for a Postgres error) code, table and constraint of an error, with its causes. For logs only. */
export function describeError(error: unknown, depth = 0): Record<string, unknown> {
  if (!(error instanceof Error)) return { message: cleanText(String(error)) };
  const pg = error as Error & { code?: unknown; table?: unknown; constraint?: unknown };
  const out: Record<string, unknown> = { name: error.name, message: cleanText(error.message) };
  if (typeof pg.code === "string") out.code = pg.code;
  if (typeof pg.table === "string") out.table = pg.table;
  if (typeof pg.constraint === "string") out.constraint = pg.constraint;
  if (error.stack) out.stack = cleanText(error.stack);
  if (error.cause !== undefined && depth < 3) out.cause = describeError(error.cause, depth + 1);
  return out;
}

// ---- writing --------------------------------------------------------------------------------

/** Writes one line: time, level, event, the request id and org of the current request, then `fields`. */
export function log(level: Level, event: string, fields: Fields = {}): void {
  const current = currentScope();
  const line: Fields = { time: new Date().toISOString(), level, event };
  if (current) {
    line.requestId = current.requestId;
    if (current.orgId) line.orgId = current.orgId;
  }
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || ["time", "level", "event"].includes(key)) continue;
    line[key] = clean(value, key);
  }
  let text: string;
  try { text = JSON.stringify(line); } catch { text = JSON.stringify({ time: line.time, level, event, note: "unserializable fields" }); }
  sink(text, level);
}

export const logger = {
  info: (event: string, fields?: Fields) => log("info", event, fields),
  warn: (event: string, fields?: Fields) => log("warn", event, fields),
  /** `error` is logged with its real message and stack. That is the one place they go. */
  error: (event: string, error: unknown, fields: Fields = {}) => log("error", event, { ...fields, error: describeError(error) }),
};
