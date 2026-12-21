// Shared setup for the customer-account tests: an app with the real routes, a mail transport that keeps what it was asked to send, a
// clock that can be moved, and a helper that walks the whole sign-in (authorize, email, code, token) the way the storefront does.
// Not imported by production code.
import { createHash, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { adminRoutes } from "../admin/routes.ts";
import type { RateOptions } from "../fulfillment/shop-ports.ts";
import type { Db } from "../db/client.ts";
import { checkoutRoutes } from "../checkout/routes.ts";
import { fakeDeps } from "../checkout/test-support.ts";
import type { FakeStripe } from "../checkout/test-support.ts";
import type { EmailDeps } from "../email/config.ts";
import type { EmailMessage, EmailTransport } from "../email/transport.ts";
import { API_VERSION } from "../http/api-version.ts";
import { onServerError, requestLogging } from "../ops/http.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";
import { registerClient, shopNumber } from "./clients.ts";
import type { CustomerDeps } from "./config.ts";
import { customerRoutes } from "./routes.ts";
import { testKey } from "../governance/test-support.ts";

export const SECRET = "customer-secret-for-tests-0123456789abcdef";
export const ADMIN_TOKEN = testKey("customer-admin-token-for-tests");
export const REDIRECT = "https://shop.test/account/authorize";
export const SHOP_ID = "1";
const b64url = (b: Buffer) => b.toString("base64url");

export class Mailbox implements EmailTransport {
  readonly name = "capture";
  sent: EmailMessage[] = [];
  failNext = false;
  async send(message: EmailMessage) {
    if (this.failNext) { this.failNext = false; throw new Error("smtp is down"); }
    this.sent.push(message);
  }
  /** The six-digit code in the last message to `to`. */
  codeFor(to: string): string {
    const message = [...this.sent].reverse().find((m) => m.to === to);
    const match = message && /\b(\d{6})\b/.exec(message.text);
    if (!match) throw new Error(`no code was mailed to ${to}`);
    return match[1];
  }
}

export type Clock = { now: number };

export function customerApp(db: Db, stripe: FakeStripe, opts: { allowedRecipients?: string[] | null; secret?: string | undefined; /** The shop's label provider's local base URLs (src/fulfillment/shop-ports.ts). */ rateOptions?: RateOptions } = {}) {
  const clock: Clock = { now: Date.UTC(2026, 11, 6, 12) };
  const mailbox = new Mailbox();
  const email: EmailDeps = {
    from: "Test Shop <shop@archway.test>", transport: mailbox, allowedRecipients: opts.allowedRecipients === undefined ? null : opts.allowedRecipients, publicUrl: "http://archway.test", statusLinkSecret: SECRET,
  };
  const deps: CustomerDeps = {
    secret: "secret" in opts ? opts.secret : SECRET, problem: undefined, email, publicUrl: "http://archway.test", storefrontUrl: "http://store.test", now: () => new Date(clock.now),
  };
  const app = new Hono();
  app.use("*", requestLogging());
  app.onError(onServerError);
  const checkout = fakeDeps(stripe);
  app.route("/", checkoutRoutes(db, checkout));
  app.route("/", webhookRoutes(db, checkout));
  app.route("/", adminRoutes(db, { rateOptions: opts.rateOptions }, email));
  app.route("/", customerRoutes(db, deps));
  return { app, clock, mailbox, deps };
}
export type CustomerTestApp = ReturnType<typeof customerApp>;

/** `shop` is the number the sign-in server serves this client under: `/authentication/{shop}`. */
export type Client = { clientId: string; clientSecret: string; shop: string };
export const newClient = async (db: Db, orgId: string, redirectUris: string[] = [REDIRECT]): Promise<Client> => {
  const made = await registerClient(db, orgId, { redirectUris });
  return { clientId: made.clientId, clientSecret: made.clientSecret!, shop: shopNumber(orgId) };
};

export const pkce = () => {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
};

const FORM = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" };
export const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
export const hidden = (page: string, name: string) => {
  const match = new RegExp(`name="${name}" value="([^"]*)"`).exec(page);
  if (!match) throw new Error(`no ${name} field in the page`);
  return match[1].replace(/&amp;/g, "&");
};

export const authorizeUrl = (client: Client, p: { challenge: string; state?: string; nonce?: string; redirect?: string; scope?: string }) =>
  `/authentication/${client.shop}/oauth/authorize?${form({
    client_id: client.clientId, response_type: "code", redirect_uri: p.redirect ?? REDIRECT, scope: p.scope ?? "openid email customer-account-api:full",
    state: p.state ?? "state-1", nonce: p.nonce ?? "nonce-1", code_challenge: p.challenge, code_challenge_method: "S256",
  })}`;

export const basic = (c: Client) => `Basic ${Buffer.from(`${c.clientId}:${c.clientSecret}`).toString("base64")}`;

export const tokenRequest = (t: Pick<CustomerTestApp, "app">, client: Client, fields: Record<string, string>) =>
  t.app.request(`/authentication/${client.shop}/oauth/token`, { method: "POST", headers: { ...FORM, authorization: basic(client) }, body: form(fields) });

export type Tokens = { access_token: string; refresh_token: string; id_token: string; expires_in: number; token_type: string; scope: string };

/** The whole sign-in for `email`. Returns the tokens and the values the storefront would hold on to. */
export async function signIn(t: Pick<CustomerTestApp, "app" | "mailbox">, client: Client, email: string, over: { nonce?: string; state?: string; scope?: string } = {}) {
  const { verifier, challenge } = pkce();
  const authorize = await t.app.request(authorizeUrl(client, { challenge, nonce: over.nonce, state: over.state, scope: over.scope }));
  if (authorize.status !== 200) throw new Error(`authorize answered ${authorize.status}`);
  const emailStep = await t.app.request(`/authentication/${client.shop}/login/email`, { method: "POST", headers: FORM, body: form({ ctx: hidden(await authorize.text(), "ctx"), email }) });
  const codePage = await emailStep.text();
  if (emailStep.status !== 200) throw new Error(`email step answered ${emailStep.status}: ${codePage.slice(0, 200)}`);
  const codeStep = await t.app.request(`/authentication/${client.shop}/login/code`, { method: "POST", headers: FORM, body: form({ ctx: hidden(codePage, "ctx"), code: t.mailbox.codeFor(email.trim().toLowerCase()) }) });
  if (codeStep.status !== 302) throw new Error(`code step answered ${codeStep.status}`);
  const back = new URL(codeStep.headers.get("location")!);
  const token = await tokenRequest(t, client, { grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: REDIRECT, code_verifier: verifier });
  if (token.status !== 200) throw new Error(`token answered ${token.status}: ${await token.text()}`);
  return { tokens: (await token.json()) as Tokens, verifier, state: back.searchParams.get("state"), iss: back.searchParams.get("iss") };
}

export const query = async (t: Pick<CustomerTestApp, "app">, accessToken: string | null, document: string, variables: Record<string, unknown> = {}) => {
  const res = await t.app.request(`/${SHOP_ID}/account/customer/api/${API_VERSION}/graphql`, {
    method: "POST", headers: { "content-type": "application/json", ...(accessToken ? { authorization: accessToken } : {}) }, body: JSON.stringify({ query: document, variables }),
  });
  return { status: res.status, json: (await res.json()) as { data?: any; errors?: any[] } };
};
