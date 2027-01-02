// Email settings read from the environment, and the rule that keeps a test order from emailing a real person.
//
//   EMAIL_PROVIDER            resend | smtp | log (default log)
//   EMAIL_FROM                the From header, e.g. `Mock Shop <orders@shop.example>`. resend and smtp refuse to send without it.
//   EMAIL_ALLOWED_RECIPIENTS  outside production (ARCHWAY_ENV, else VERCEL_ENV), the only addresses mail goes to: a comma list of addresses and `*@domain`
//   RESEND_API_KEY            for resend
//   SMTP_HOST, SMTP_PORT, SMTP_SECURITY (starttls|tls; true/false accepted for SMTP_SECURE compatibility), SMTP_USER, SMTP_PASSWORD   for smtp
//
// A bad setting must not take the storefront down, so building the settings never throws. A problem is kept as text and
// raised as EmailNotConfigured when something tries to send.
import { environmentName } from "../checkout/environment.ts";
import { settingsFromEnv } from "../shop/settings.ts";
import type { ShopSettings } from "../shop/settings.ts";
import { logTransport, resendTransport, smtpHostname, smtpTransport } from "./transport.ts";
import type { EmailTransport } from "./transport.ts";

export type EmailDeps = {
  onlyOrgId?: string;
  from?: string;
  transport?: EmailTransport;
  /** Why mail cannot be sent, when it cannot. Unset means ready. */
  problem?: string;
  /** Lower-case addresses and `*@domain` patterns mail may go to. null means production: any address. */
  allowedRecipients: string[] | null;
  /** Where shoppers reach this API, for the thank-you link. */
  publicUrl: string;
  /** The shop's own site (ARCHWAY_STOREFRONT_URL), for the link in an abandoned-checkout reminder. Without it that mail has no link. */
  storefrontUrl?: string;
  /** The secret that signs order status links (src/customer/status.ts). Without it the confirmation carries no status link. */
  statusLinkSecret?: string;
};

export class EmailNotConfigured extends Error {}

/**
 * Whether this deployment may mail anyone. The same rule the checkout tags Stripe objects with (environmentName): ARCHWAY_ENV, else
 * Vercel's environment, else local. NODE_ENV is not consulted: it says how the code was built, and a staging server built for
 * production would otherwise mail real shoppers. A server outside Vercel that is production sets ARCHWAY_ENV=production.
 */
export const isProduction = (env: NodeJS.ProcessEnv): boolean => environmentName(env) === "production";

export const parseAllowlist = (value: string | undefined): string[] =>
  (value ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter((entry) => /^(\*|[^\s@*]+)@[^\s@*]+$/.test(entry));

/** Whether `address` is one plain address: no display name, list, line break or quote. */
export const isPlainAddress = (address: string) => /^[^\s@<>,;"()[\]\\]+@[^\s@<>,;"()[\]\\]+\.[^\s@<>,;"()[\]\\]+$/.test(address);
/** Whether mail may go to `address`: always in production (null), otherwise only when the list names it or its domain. */
export function recipientAllowed(allowed: string[] | null, address: string): boolean {
  if (allowed === null) return true;
  const lower = address.trim().toLowerCase();
  const domain = lower.slice(lower.lastIndexOf("@") + 1);
  return allowed.some((entry) => entry === lower || (entry.startsWith("*@") && entry.slice(2) === domain));
}

/** Normalizes SMTP_SECURITY (accepting boolean true/false from legacy SMTP_SECURE fallbacks). */
export function normalizeSmtpSecurity(value: string | undefined): "starttls" | "tls" | null {
  const raw = value?.trim().toLowerCase() || "starttls";
  if (raw === "tls" || raw === "true") return "tls";
  if (raw === "starttls" || raw === "false") return "starttls";
  return null;
}

/** Returns the transport for EMAIL_PROVIDER, or the reason there is none. */
function buildTransport(env: ShopSettings["email"]): { transport?: EmailTransport; problem?: string } {
  const provider = (env.provider || "log").trim().toLowerCase();
  if (provider === "log") return { transport: logTransport() };
  if (provider === "resend") {
    return env.resendApiKey ? { transport: resendTransport({ apiKey: env.resendApiKey }) } : { problem: "EMAIL_PROVIDER=resend needs RESEND_API_KEY" };
  }
  if (provider === "smtp") {
    if (!env.smtpHost) return { problem: "EMAIL_PROVIDER=smtp needs SMTP_HOST" };
    const security = normalizeSmtpSecurity(env.smtpSecurity);
    if (!security) return { problem: "SMTP_SECURITY must be starttls or tls" };
    if (!smtpHostname(env.smtpHost)) return { problem: "SMTP_HOST must be a DNS hostname" };
    const port = env.smtpPort ? Number(env.smtpPort) : undefined;
    if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) return { problem: "SMTP_PORT must be a port number" };
    return { transport: smtpTransport({ host: env.smtpHost, port, security, user: env.smtpUser || undefined, password: env.smtpPassword || undefined }) };
  }
  return { problem: `EMAIL_PROVIDER must be resend, smtp or log, not ${JSON.stringify(provider.slice(0, 40))}` };
}

export function emailDepsFromEnv(env: NodeJS.ProcessEnv, settings = settingsFromEnv(env)): EmailDeps {
  const { email, urls, customer } = settings;
  const from = email.from?.trim() || undefined;
  const built = buildTransport(email);
  return {
    from,
    transport: built.transport,
    problem: built.problem ?? (from && /[\r\n]/.test(from) ? "EMAIL_FROM must be one line" : undefined),
    allowedRecipients: isProduction(env) ? null : parseAllowlist(env.EMAIL_ALLOWED_RECIPIENTS),
    publicUrl: (urls.publicUrl ?? "http://127.0.0.1:4318").replace(/\/+$/, ""),
    storefrontUrl: urls.storefrontUrl?.trim().replace(/\/+$/, "") || undefined,
    statusLinkSecret: (customer.secret ?? "").length >= 32 ? customer.secret : undefined,
  };
}

/** The settings with everything a send needs, or EmailNotConfigured saying what is missing. */
export function requireReady(deps: EmailDeps): EmailDeps & { from: string; transport: EmailTransport } {
  // The log transport sends nothing, so it needs no sender; every real transport does.
  if (!deps.from && deps.transport?.name !== "log") throw new EmailNotConfigured("Set EMAIL_FROM; nothing is sent without it");
  if (deps.problem) throw new EmailNotConfigured(deps.problem);
  if (!deps.transport) throw new EmailNotConfigured("No email transport");
  return { ...deps, from: deps.from ?? "", transport: deps.transport };
}

/**
 * Whether a message to `address` would really leave this server: a transport that sends (not the log one), nothing misconfigured, a sender,
 * and an address the allowlist lets through. The thank-you page says "a confirmation email is on its way" only when this is true.
 */
export function wouldSendTo(deps: EmailDeps | undefined, address: string): boolean {
  if (!deps?.transport || deps.transport.name === "log" || deps.problem || !deps.from) return false;
  return recipientAllowed(deps.allowedRecipients, address);
}

/**
 * The shop's own address, for "Contact us": the one in EMAIL_FROM (`Shop <orders@shop.example>` or a bare address), unless it is a no-reply
 * address, which nobody can write to. Undefined when there is none.
 */
export function shopContactAddress(deps: EmailDeps | undefined): string | undefined {
  const from = deps?.from;
  if (!from) return undefined;
  const address = /<([^<>]+)>\s*$/.exec(from)?.[1] ?? from;
  const plain = address.trim();
  if (!isPlainAddress(plain) || /^(no-?reply|do-?not-?reply)@/i.test(plain)) return undefined;
  return plain;
}
