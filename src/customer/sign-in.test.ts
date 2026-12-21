// The sign-in server against a real Postgres: the discovery documents, the authorize step, the passwordless email-and-code steps, the
// token endpoint (PKCE, client authentication, refresh and its replay) and logout. Every request goes through the real routes.
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { customers, loginCodes, outbox } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { sha256 } from "./crypto.ts";
import {
  authorizeUrl, basic, customerApp, form, hidden, newClient, pkce, query, REDIRECT, SECRET, SHOP_ID, signIn, tokenRequest,
} from "./test-support.ts";
import type { Client, CustomerTestApp } from "./test-support.ts";

const FORM_HEADERS = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" };
let base = ""; // `/authentication/{the shop number}`, set once the shop exists
const jwtClaims = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8")) as Record<string, any>;

describe("sign-in server", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let c: CustomerTestApp;
  let client: Client;
  let restoreLog: () => void;

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("signin");
    shop = await seedShop(t.db);
    c = customerApp(t.db, new FakeStripe());
    client = await newClient(t.db, shop.orgId);
    base = `/authentication/${client.shop}`;
  });
  after(async () => {
    restoreLog();
    await t.drop();
  });

  const post = (path: string, fields: Record<string, string>, headers: Record<string, string> = FORM_HEADERS) =>
    c.app.request(`${base}${path}`, { method: "POST", headers, body: form(fields) });
  const emailStep = async (email: string) => {
    const { challenge } = pkce();
    const page = await (await c.app.request(authorizeUrl(client, { challenge }))).text();
    return { ctx: hidden(page, "ctx"), res: await post("/login/email", { ctx: hidden(page, "ctx"), email }) };
  };

  test("discovery names the issuer and every endpoint, and the JWKS holds the key that signs ID tokens", async () => {
    const doc = await (await c.app.request(`${base}/.well-known/openid-configuration`)).json() as Record<string, any>;
    assert.equal(doc.issuer, `http://archway.test${base}`);
    assert.equal(doc.authorization_endpoint, `${doc.issuer}/oauth/authorize`);
    assert.equal(doc.token_endpoint, `${doc.issuer}/oauth/token`);
    assert.equal(doc.end_session_endpoint, `${doc.issuer}/logout`);
    assert.deepEqual(doc.code_challenge_methods_supported, ["S256"]);
    const jwks = await (await c.app.request(`${base}/.well-known/jwks.json`)).json() as { keys: Record<string, string>[] };
    assert.equal(jwks.keys.length, 1);
    assert.equal(jwks.keys[0].alg, "ES256");
    assert.equal(jwks.keys[0].d, undefined, "the private part is never published");
  });

  test("a full sign-in returns tokens, an ID token signed by the published key with the issuer, audience, nonce and a future expiry", async () => {
    const { tokens } = await signIn(c, client, "Ada@Example.com", { nonce: "n-123" });
    assert.equal(tokens.token_type, "Bearer");
    assert.equal(tokens.expires_in, 3600);
    assert.match(tokens.access_token, /^shcat_/);
    assert.match(tokens.refresh_token, /^shcrt_/);
    const claims = jwtClaims(tokens.id_token);
    assert.equal(claims.iss, `http://archway.test${base}`);
    assert.equal(claims.aud, client.clientId);
    assert.equal(claims.nonce, "n-123");
    assert.equal(claims.email, "ada@example.com");
    assert.ok(claims.exp > c.clock.now / 1000);
    const [{ keys: [jwk] }] = [await (await c.app.request(`${base}/.well-known/jwks.json`)).json() as { keys: Record<string, string>[] }];
    const [head, body, sig] = tokens.id_token.split(".");
    assert.ok(verify("sha256", Buffer.from(`${head}.${body}`), { key: createPublicKey({ key: jwk as never, format: "jwk" }), dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")));
  });

  test("a customer who never ordered is created on first sign-in with a verified email, and the events say so", async () => {
    await signIn(c, client, "New.Person@example.com");
    const [customer] = await t.db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.email, "new.person@example.com")));
    assert.ok(customer.emailVerifiedAt);
    const topics = (await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId))).map((r) => r.topic);
    for (const topic of ["customers/create", "customers/enable", "customer_sessions/create"]) assert.ok(topics.includes(topic), topic);
  });

  test("the one-time code is stored only as a keyed hash and never in the outbox", async () => {
    await emailStepFor("hash@example.com");
    const code = c.mailbox.codeFor("hash@example.com");
    const rows = await t.db.select().from(loginCodes).where(and(eq(loginCodes.orgId, shop.orgId), eq(loginCodes.email, "hash@example.com")));
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0].codeSha256, sha256(code));
    assert.ok(!rows[0].codeSha256.includes(code));
    const leaked = (await t.db.select().from(outbox).where(eq(outbox.orgId, shop.orgId))).filter((r) => JSON.stringify(r.payload).includes(code));
    assert.deepEqual(leaked, []);
  });
  async function emailStepFor(email: string) {
    const r = await emailStep(email);
    assert.equal(r.res.status, 200);
  }

  test("a wrong code is refused and counted; the fifth wrong guess retires the code, even before the right one is typed", async () => {
    const { res, ctx } = await emailStep("guess@example.com");
    const codeCtx = hidden(await res.text(), "ctx");
    assert.ok(ctx);
    const right = c.mailbox.codeFor("guess@example.com");
    const wrong = right === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) assert.equal((await post("/login/code", { ctx: codeCtx, code: wrong })).status, 400);
    const late = await post("/login/code", { ctx: codeCtx, code: right });
    assert.equal(late.status, 400, "the code is used up");
    assert.equal(late.headers.get("location"), null);
  });

  test("a code expires after ten minutes, and a newer code replaces the older one", async () => {
    const first = await emailStep("clock@example.com");
    const firstCtx = hidden(await first.res.text(), "ctx");
    const firstCode = c.mailbox.codeFor("clock@example.com");
    const second = await emailStep("clock@example.com");
    assert.equal(second.res.status, 200);
    const secondCode = c.mailbox.codeFor("clock@example.com");
    if (firstCode !== secondCode) assert.equal((await post("/login/code", { ctx: firstCtx, code: firstCode })).status, 400, "the replaced code no longer works");
    c.clock.now += 11 * 60_000;
    assert.equal((await post("/login/code", { ctx: firstCtx, code: secondCode })).status, 400, "an expired code does not work");
    c.clock.now -= 11 * 60_000;
  });

  test("no more than five codes go to one address in ten minutes", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await emailStep("flood@example.com")).res.status);
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429]);
    assert.equal(c.mailbox.sent.filter((m) => m.to === "flood@example.com").length, 5);
    c.clock.now += 11 * 60_000;
  });

  test("the code page lets its form end in a redirect to the registered storefront, and nowhere else", async () => {
    const { res } = await emailStep("csp@example.com");
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.match(csp, /form-action 'self' https:\/\/shop\.test(;|$)/);
    assert.ok(!csp.includes("*"));
  });

  test("an invalid email address is refused on the page and sends nothing", async () => {
    const before = c.mailbox.sent.length;
    const { res } = await emailStep("not-an-address");
    assert.equal(res.status, 400);
    assert.equal(c.mailbox.sent.length, before);
  });

  test("outside production a mail to an address that is not allow-listed is not sent, and the page reads the same", async () => {
    const blocked = customerApp(t.db, new FakeStripe(), { allowedRecipients: ["*@allowed.test"] });
    const { challenge } = pkce();
    const page = await (await blocked.app.request(authorizeUrl(client, { challenge }))).text();
    const res = await blocked.app.request(`${base}/login/email`, { method: "POST", headers: FORM_HEADERS, body: form({ ctx: hidden(page, "ctx"), email: "stranger@example.com" }) });
    assert.equal(res.status, 200);
    assert.match(await res.text(), /six-digit code/);
    assert.deepEqual(blocked.mailbox.sent, []);
  });

  test("a mail that cannot be sent says so instead of pretending", async () => {
    c.mailbox.failNext = true;
    assert.equal((await emailStep("down@example.com")).res.status, 502);
  });

  test("the forms accept a post only from this site", async () => {
    const { challenge } = pkce();
    const page = await (await c.app.request(authorizeUrl(client, { challenge }))).text();
    const ctx = hidden(page, "ctx");
    assert.equal((await post("/login/email", { ctx, email: "x@example.com" }, { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await post("/login/email", { ctx, email: "x@example.com" }, { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.test" })).status, 403);
    assert.equal((await post("/login/email", { ctx: ctx.slice(0, -4) + "AAAA", email: "x@example.com" })).status, 400, "a changed form state is refused");
  });

  test("an unknown client or a redirect URI that was not registered gets a page, never a redirect", async () => {
    const { challenge } = pkce();
    const wrongUri = await c.app.request(authorizeUrl(client, { challenge, redirect: "https://evil.test/account/authorize" }));
    assert.equal(wrongUri.status, 400);
    assert.equal(wrongUri.headers.get("location"), null);
    const unknown = await c.app.request(authorizeUrl({ clientId: "shp_unknown00", clientSecret: "x", shop: client.shop }, { challenge }));
    assert.equal(unknown.status, 400);
    assert.equal(unknown.headers.get("location"), null);
  });

  test("a request without PKCE or the openid scope goes back to the registered address with an error and the state", async () => {
    const noPkce = await c.app.request(authorizeUrl(client, { challenge: "short" }));
    assert.equal(noPkce.status, 302);
    const to = new URL(noPkce.headers.get("location")!);
    assert.equal(`${to.origin}${to.pathname}`, REDIRECT);
    assert.equal(to.searchParams.get("error"), "invalid_request");
    assert.equal(to.searchParams.get("state"), "state-1");
    const noScope = new URL((await c.app.request(authorizeUrl(client, { challenge: pkce().challenge, scope: "email" }))).headers.get("location")!);
    assert.equal(noScope.searchParams.get("error"), "invalid_scope");
  });

  test("the token endpoint needs the client's secret and the PKCE verifier, and a code works once", async () => {
    const { challenge, verifier } = pkce();
    const page = await (await c.app.request(authorizeUrl(client, { challenge }))).text();
    const codePage = await (await post("/login/email", { ctx: hidden(page, "ctx"), email: "pkce@example.com" })).text();
    const back = new URL((await post("/login/code", { ctx: hidden(codePage, "ctx"), code: c.mailbox.codeFor("pkce@example.com") })).headers.get("location")!);
    const code = back.searchParams.get("code")!;
    const grant = { grant_type: "authorization_code", code, redirect_uri: REDIRECT };

    const noSecret = await c.app.request(`${base}/oauth/token`, { method: "POST", headers: FORM_HEADERS, body: form({ ...grant, client_id: client.clientId, code_verifier: verifier }) });
    assert.equal(noSecret.status, 401);
    const wrongSecret = await tokenRequest(c, { ...client, clientSecret: "wrong-secret-wrong-secret" }, { ...grant, code_verifier: verifier });
    assert.equal(wrongSecret.status, 401);
    const wrongVerifier = await tokenRequest(c, client, { ...grant, code_verifier: pkce().verifier });
    assert.equal(wrongVerifier.status, 400);
    assert.equal((await wrongVerifier.json() as { error: string }).error, "invalid_grant");
    // The wrong verifier spent the code: a thief who has the code but not the verifier gets one try.
    assert.equal((await tokenRequest(c, client, { ...grant, code_verifier: verifier })).status, 400);
  });

  test("a code is bound to its redirect URI", async () => {
    const { challenge, verifier } = pkce();
    const page = await (await c.app.request(authorizeUrl(client, { challenge }))).text();
    const codePage = await (await post("/login/email", { ctx: hidden(page, "ctx"), email: "bound@example.com" })).text();
    const back = new URL((await post("/login/code", { ctx: hidden(codePage, "ctx"), code: c.mailbox.codeFor("bound@example.com") })).headers.get("location")!);
    const res = await tokenRequest(c, client, { grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: "https://shop.test/other", code_verifier: verifier });
    assert.equal(res.status, 400);
  });

  test("a client from another org cannot use this client's code", async () => {
    const other = await seedShop(t.db);
    const otherClient = await newClient(t.db, other.orgId);
    const { challenge, verifier } = pkce();
    const page = await (await c.app.request(authorizeUrl(client, { challenge }))).text();
    const codePage = await (await post("/login/email", { ctx: hidden(page, "ctx"), email: "cross@example.com" })).text();
    const back = new URL((await post("/login/code", { ctx: hidden(codePage, "ctx"), code: c.mailbox.codeFor("cross@example.com") })).headers.get("location")!);
    const res = await tokenRequest(c, otherClient, { grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: REDIRECT, code_verifier: verifier });
    assert.equal(res.status, 400);
  });

  test("a refresh gives new tokens and retires the old pair; using an old refresh token again revokes the whole session", async () => {
    const { tokens } = await signIn(c, client, "refresh@example.com");
    assert.equal((await query(c, tokens.access_token, "{ customer { id } }")).status, 200);
    const refreshed = await tokenRequest(c, client, { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    assert.equal(refreshed.status, 200);
    const next = await refreshed.json() as { access_token: string; refresh_token: string; id_token?: string };
    assert.notEqual(next.access_token, tokens.access_token);
    assert.equal(next.id_token, undefined, "a refresh keeps the ID token the client already holds");
    assert.equal((await query(c, next.access_token, "{ customer { id } }")).status, 200);
    const replay = await tokenRequest(c, client, { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    assert.equal(replay.status, 400);
    assert.equal((await query(c, next.access_token, "{ customer { id } }")).status, 401, "the replay revoked the session");
  });

  test("an access token stops working after an hour, and the refresh token still gets a new one", async () => {
    const { tokens } = await signIn(c, client, "hour@example.com");
    c.clock.now += 61 * 60_000;
    assert.equal((await query(c, tokens.access_token, "{ customer { id } }")).status, 401);
    const refreshed = await tokenRequest(c, client, { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    assert.equal(refreshed.status, 200);
    c.clock.now -= 61 * 60_000;
  });

  test("logout revokes the session and returns only to an origin the client registered", async () => {
    const { tokens } = await signIn(c, client, "bye@example.com");
    const evil = await c.app.request(`${base}/logout?${form({ id_token_hint: tokens.id_token, post_logout_redirect_uri: "https://evil.test/" })}`);
    assert.equal(evil.status, 200, "no redirect to an unregistered origin");
    assert.equal((await query(c, tokens.access_token, "{ customer { id } }")).status, 401, "the session was revoked");
    const second = await signIn(c, client, "bye@example.com");
    const ok = await c.app.request(`${base}/logout?${form({ id_token_hint: second.tokens.id_token, post_logout_redirect_uri: "https://shop.test/" })}`);
    assert.equal(ok.status, 302);
    assert.equal(ok.headers.get("location"), "https://shop.test/");
    const forged = await c.app.request(`${base}/logout?${form({ id_token_hint: `${second.tokens.id_token.slice(0, -4)}AAAA`, post_logout_redirect_uri: "https://shop.test/" })}`);
    assert.equal(forged.status, 200, "a forged hint does not redirect");
  });

  test("the authorization header carries the token with or without Bearer, and a missing or wrong token is a 401", async () => {
    const { tokens } = await signIn(c, client, "auth@example.com");
    assert.equal((await query(c, tokens.access_token, "{ customer { id } }")).status, 200);
    assert.equal((await query(c, `Bearer ${tokens.access_token}`, "{ customer { id } }")).status, 200);
    assert.equal((await query(c, null, "{ customer { id } }")).status, 401);
    assert.equal((await query(c, "shcat_wrong", "{ customer { id } }")).status, 401);
  });

  test("without ARCHWAY_CUSTOMER_SECRET the sign-in and the API answer 503", async () => {
    const off = customerApp(t.db, new FakeStripe(), { secret: undefined });
    assert.equal((await off.app.request(`${base}/.well-known/openid-configuration`)).status, 503);
    assert.equal((await off.app.request(`/${SHOP_ID}/account/customer/api/2026-10/graphql`, { method: "POST", body: "{}" })).status, 503);
  });

  test("the secret signs ID tokens: another secret publishes another key", async () => {
    const jwks = async (secret: string) => {
      const x = customerApp(t.db, new FakeStripe());
      x.deps.secret = secret;
      return (await (await x.app.request(`${base}/.well-known/jwks.json`)).json() as { keys: { x: string }[] }).keys[0].x;
    };
    assert.equal(await jwks(SECRET), await jwks(SECRET));
    assert.notEqual(await jwks(SECRET), await jwks("another-secret-another-secret-another"));
  });

  test("basic client authentication also works with the id and secret in the body, and a refresh needs the same client", async () => {
    const { tokens } = await signIn(c, client, "body@example.com");
    const res = await c.app.request(`${base}/oauth/token`, {
      method: "POST", headers: FORM_HEADERS, body: form({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: client.clientId, client_secret: client.clientSecret }),
    });
    assert.equal(res.status, 200);
    const other = await newClient(t.db, shop.orgId);
    const stolen = await c.app.request(`${base}/oauth/token`, {
      method: "POST", headers: { ...FORM_HEADERS, authorization: basic(other) }, body: form({ grant_type: "refresh_token", refresh_token: ((await res.json()) as { refresh_token: string }).refresh_token }),
    });
    assert.equal(stolen.status, 400);
  });
});
