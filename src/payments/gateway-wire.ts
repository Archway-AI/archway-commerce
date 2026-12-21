import type { CallOptions } from "../checkout/stripe.ts";
import { fromMinor, money, toMinor } from "../money/money.ts";
import type { ShopSettings, paypalBindings } from "../shop/settings.ts";
import type { PayPalOptions } from "./paypal-client.ts";
import { paypalPartnerConfig } from "./paypal-connect-config.ts";
import { isLivePaymentsAllowed } from "./port.ts";
import type { Amount, Failure, Result, Route } from "./port.ts";

function failure(error: Failure) {
  return { ok: false as const, error };
}

export const configuration = () => failure({ kind: "provider", code: "configuration", unknown: false });
export const invalid = () => failure({ kind: "provider", code: "invalid", unknown: false });
export const malformed = (unknown = false) => failure({ kind: "provider", code: "malformed", unknown });

export function decimal(amount: Amount): string {
  if (typeof amount.minor !== "bigint" || amount.minor <= 0n) throw new RangeError("Invalid amount");
  return fromMinor(amount.minor, amount.currency);
}

export function parseAmount(text: unknown, currency: string): Amount {
  if (typeof text !== "string" || text.length > 64 || text.trim() !== text) throw new RangeError("Invalid decimal");
  return money(toMinor(text, currency), currency);
}

// Each object member contributes one colon outside strings. JSON.parse collapses
// duplicate names (including escape-equivalent ones), reducing that count.
export function parseWireJson(text: string): unknown {
  const json = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let members = 0;
  let quoted = false;
  let depth = 0;
  for (let i = 0; i < json.length; i++) {
    const c = json[i];
    if (quoted && c === "\\") i++;
    else if (c === '"') quoted = !quoted;
    else if (!quoted) {
      if (c === ":") members++;
      if (c === "}" || c === "]") depth--;
      if ((c === "{" || c === "[") && ++depth > 64) throw new SyntaxError("Excess nesting");
    }
  }
  // Node's reviver source preserves significant digits and trailing zeroes.
  const value: unknown = JSON.parse(json, (_key: string, v: unknown, context?: { source?: string }) => {
    if (v && typeof v === "object" && !Array.isArray(v)) members -= Object.keys(v).length;
    if (typeof v !== "number") return v;
    if (!context?.source) throw new SyntaxError("Missing numeric source");
    return context.source;
  });
  if (members !== 0) throw new SyntaxError("Duplicate member");
  return value;
}

const maxBytes = 4 * 1024 * 1024;

export async function post(url: string, body: string, contentType: string, options: CallOptions,
  transport: typeof fetch, write: boolean): Result<string> {
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0 || options.timeoutMs > 2147483647 ||
      (options.retries !== 0 && (write || options.retries !== 1))) return invalid();
  try {
    const response = await transport(url, {
      method: "POST", headers: { "content-type": contentType }, body,
      redirect: "error", signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) return configuration();
      if (response.status === 400 || response.status === 422) return invalid();
      return failure({ kind: "retryable", code: response.status === 429 ? "rate" : "unavailable", outcome: "unknown" });
    }
    if (!response.body) return malformed(write);
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let result = "";
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) return malformed(write);
      try { result += decoder.decode(chunk, { stream: true }); }
      catch { return malformed(write); }
    }
    try { return { ok: true, value: result + decoder.decode() }; }
    catch { return malformed(write); }
  } catch {
    // A reset can arrive after the processor committed. Never replay the POST.
    return failure({ kind: "retryable", code: "timeout", outcome: "unknown" });
  }
}

export function paypalByokOptions(settings: ShopSettings["paypal"], live: boolean) {
  const { clientId, clientSecret, merchantId, environment, webhookId } = settings;
  if (!clientId || !clientSecret || !merchantId || !webhookId ||
      environment !== (live ? "production" : "sandbox")) return;
  return { clientId, clientSecret, live, webhookId, seller: merchantId };
}

// New starts use the selected seller. Servicing an existing payment always uses its persisted route.
export function paypalProviderFactory(settings: ShopSettings["paypal"], sellers: ReturnType<typeof paypalBindings>,
  env: NodeJS.ProcessEnv, byokOnly: boolean) {
  function credentials(row: typeof sellers[number]): PayPalOptions | undefined {
    const { live, merchantRef } = row;
    if (live && !isLivePaymentsAllowed("paypal", env)) return;
    if (row.authMode === "oauth_partner") {
      const config = !byokOnly && paypalPartnerConfig(live, env);
      if (!config) return;
      const { clientId, clientSecret, bnCode } = config;
      return { live, clientId, clientSecret, bnCode, merchantId: merchantRef, env };
    }
    if (row.authMode !== "byok") return;
    const keys = paypalByokOptions(settings, live);
    if (keys?.seller === merchantRef) return { live, clientId: keys.clientId, clientSecret: keys.clientSecret, env };
  }
  const seller = sellers.find(row => row.selected);
  const selected = seller && credentials(seller);
  return {
    sdk: selected && seller ? { clientId: selected.clientId, merchantId: selected.merchantId, live: seller.live, accountId: seller.accountId } : undefined,
    forRoute(route: Route) {
      if (route.paymentProvider !== "paypal") return;
      const match = sellers.find(r => r.accountId === route.accountId && r.merchantAccountId === route.merchantAccountId && r.live === route.live);
      return match && credentials(match);
    },
  };
}
