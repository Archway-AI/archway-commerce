// The install flow end to end with Shopify's own library (@shopify/shopify-api) playing the app, against the production dispatcher over real HTTP:
// begin -> sign in and consent -> callback -> access token -> GraphQL, offline and online tokens, token exchange, a scope change, a refused request,
// webhook signature validation and uninstall. What the library needs (and the only things this test configures for it):
//   - the shop address is a *.myshopify.com name (the library refuses other hosts): the shop setting urls.shopDomain;
//   - hostScheme "http" for the app's own address;
//   - setAbstractFetchFunc rewrites https://<shop> to the local server, since the library always calls https://<shop>/admin/....
import "@shopify/shopify-api/adapters/node";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { serve } from "@hono/node-server";
import { ApiVersion, shopifyApi } from "@shopify/shopify-api";
import type { Session } from "@shopify/shopify-api";
import { setAbstractFetchFunc } from "@shopify/shopify-api/runtime";
import { FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { shopSecrets, shopSettingsRows } from "../db/schema.ts";
import { deliverWebhooks, settleWebhookDeliveries } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { sealSecret } from "../shop/secrets.ts";
import { appCredential } from "./credential.ts";
import { clientSecretOf, hashToken } from "./secrets.ts";
import { createApp, installApp, issueToken, resolveAppToken, userIdOf } from "./store.ts";

type Json = any;
const SHOP = "apps-e2e.myshopify.com";
const WEBHOOK_KEY = "e2e-webhook-key-not-a-secret";

describe("an app installs and calls the Admin API with the official library", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let archway: string;
  let appBase: string;
  let orgId: string;
  let owner: { id: string; key: string };
  let staff: { id: string; key: string };
  let closeAll: () => Promise<void>;
  let restoreLog: () => void;
  const logs: string[] = [];
  let shopify: ReturnType<typeof shopifyApi>;
  let clientId: string;
  let clientSecret: string;
  let appId: string;
  let appVersion: number;
  let lastSession: Session | undefined;
  let lastWebhook: Json;
  const previousKey = process.env.ARCHWAY_SECRETS_KEY;

  // ---- the app: a small HTTP server using the library the way a Shopify app does ----
  function appServer() {
    return createServer(async (req, res) => {
      try {
        const url = new URL(req.url!, appBase);
        if (url.pathname === "/auth") {
          await shopify.auth.begin({ shop: SHOP, callbackPath: "/auth/callback", isOnline: url.searchParams.get("online") === "1", rawRequest: req, rawResponse: res });
        } else if (url.pathname === "/auth/callback") {
          const { session } = await shopify.auth.callback({ rawRequest: req, rawResponse: res });
          lastSession = session;
          if (!res.headersSent) { res.statusCode = 200; res.end("ok"); }
        } else if (url.pathname === "/webhooks") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk as Buffer);
          lastWebhook = await shopify.webhooks.validate({ rawBody: Buffer.concat(chunks).toString("utf8"), rawRequest: req, rawResponse: res });
          res.statusCode = 200; res.end("ok");
        } else { res.statusCode = 404; res.end(); }
      } catch (error) {
        res.statusCode = 500; res.end(String(error));
      }
    });
  }

  // ---- the "browser": follows redirects by hand and keeps one cookie jar per site ----
  const jars = new Map<string, Map<string, string>>();
  const jarOf = (origin: string) => jars.get(origin) ?? jars.set(origin, new Map()).get(origin)!;
  async function visit(url: string, init: RequestInit = {}): Promise<Response> {
    const u = new URL(url);
    const jar = jarOf(u.origin);
    const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await fetch(url, { redirect: "manual", ...init, headers: { "user-agent": "Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/130 Safari/537.36", ...(cookie ? { cookie } : {}), ...(init.headers as Record<string, string> | undefined) } });
    for (const c of res.headers.getSetCookie()) { const [pair] = c.split(";"); const i = pair.indexOf("="); jar.set(pair.slice(0, i), pair.slice(i + 1)); }
    return res;
  }
  /** What the library sends the browser to: https://<shop>/admin/..., which in this test is the local server. */
  const local = (location: string) => location.replace(`https://${SHOP}`, archway);
  const post = (url: string, form: Record<string, string>) => visit(url, {
    method: "POST", body: new URLSearchParams(form), headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(url).origin, "sec-fetch-site": "same-origin" },
  });

  async function signIn(key: string, next: string) {
    const res = await post(`${archway}/admin/sign-in`, { key, next });
    assert.equal(res.status, 303);
  }

  /** The whole install: the app starts it, the merchant signs in and consents, the browser returns, the library exchanges the code. */
  async function install(opts: { online?: boolean; asKey?: string; decision?: "install" | "cancel" } = {}) {
    jars.delete(appBase);
    if (opts.asKey) jars.delete(archway);
    const start = await visit(`${appBase}/auth?online=${opts.online ? 1 : 0}`);
    assert.equal(start.status, 302);
    const authorize = local(start.headers.get("location")!);
    let page = await visit(authorize);
    if (page.status === 401) {
      assert.match(await page.text(), /name="key"/);
      await signIn(opts.asKey ?? owner.key, new URL(authorize).pathname + new URL(authorize).search);
      page = await visit(authorize);
    }
    let back: Response;
    if (page.status === 303) back = page; // already granted: straight back to the app
    else {
      assert.equal(page.status, 200, await page.clone().text());
      const text = await page.text();
      assert.match(page.headers.get("content-security-policy")!, /form-action 'self' http:\/\/127\.0\.0\.1:\d+;/);
      const q = new URL(authorize).searchParams;
      back = await post(`${archway}/admin/oauth/authorize`, {
        client_id: q.get("client_id")!, scope: q.get("scope")!, redirect_uri: q.get("redirect_uri")!, state: q.get("state")!, shop: SHOP,
        per_user: q.getAll("grant_options[]").includes("per-user") ? "1" : "0", decision: opts.decision ?? "install",
      });
      assert.ok(text.includes("Install") || text.includes("Update"));
    }
    assert.equal(back.status, 303, (await back.clone().text()).replace(/<style>[^]*?<\/style>/, ""));
    const returnTo = back.headers.get("location")!;
    if (new URL(returnTo).searchParams.has("error")) return { returnTo, session: undefined };
    lastSession = undefined;
    const done = await visit(returnTo);
    assert.equal(done.status, 200, await done.text());
    return { returnTo, session: lastSession! };
  }

  const gql = async (session: Session, query: string) => new shopify.clients.Graphql({ session }).request(query);
  const ownerApi = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`${archway}/admin/v1/orgs/${orgId}${path}`, { method, headers: { authorization: `Bearer ${owner.key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json()) as Json };
  };

  before(async () => {
    restoreLog = setLogSink((line) => logs.push(line));
    process.env.ARCHWAY_SECRETS_KEY = Buffer.alloc(32, 7).toString("base64");
    t = await testDatabase("oauth");
    const shop = await seedShop(t.db, { stockA: 25 });
    orgId = shop.orgId;
    owner = await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Owner" });
    staff = await createKey(t.db, { orgId, kind: "person", role: "staff", display: "Staff" });
    await t.db.insert(shopSettingsRows).values({ orgId, settings: { "urls.shopDomain": SHOP } }).onConflictDoUpdate({ target: shopSettingsRows.orgId, set: { settings: { "urls.shopDomain": SHOP } } });
    const sealed = sealSecret(orgId, "webhooks.signingKey", WEBHOOK_KEY, "e2e");
    await t.db.insert(shopSecrets).values({ orgId, name: sealed.name, keyId: sealed.keyId, ciphertext: sealed.ciphertext });
    void new FakeStripe();

    const production = await createShopApp(t.db);
    const server = serve({ fetch: production.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    archway = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const app = appServer();
    await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve));
    appBase = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    closeAll = async () => { server.close(); app.close(); };

    // The developer registers the app (the admin's "Develop apps"): the client secret is shown once.
    const made = await ownerApi("POST", "/apps", { title: "E2E app", kind: "oauth", scopes: ["read_products", "write_inventory"], redirectUrls: [`${appBase}/auth/callback`], developerName: "E2E Dev" });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    clientId = made.json.app.clientId; clientSecret = made.json.clientSecret; appId = made.json.app.id; appVersion = made.json.app.version;

    shopify = shopifyApi({
      apiKey: clientId, apiSecretKey: clientSecret, scopes: ["read_products", "write_inventory"], hostName: appBase.replace("http://", ""), hostScheme: "http",
      apiVersion: ApiVersion.October26, isEmbeddedApp: false, logger: { level: 0 as never, httpRequests: false },
    });
    setAbstractFetchFunc(((url: string, init?: RequestInit) => fetch(url.replace(`https://${SHOP}`, archway), init)) as never);
  });
  after(async () => {
    await settleWebhookDeliveries();
    await closeAll();
    await t.drop();
    restoreLog();
    if (previousKey === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = previousKey;
  });

  const grant = (fields: Record<string, string>) => post(`${archway}/admin/oauth/access_token`, { client_id: clientId, client_secret: clientSecret, ...fields });
  const scopes = (token: string) => fetch(`${archway}/admin/oauth/access_scopes.json`, { headers: { "x-shopify-access-token": token } });
  const refresh = (token: string) => grant({ grant_type: "refresh_token", refresh_token: token });

  async function freshCode() {
    const fields = new URLSearchParams({ client_id: clientId, scope: "read_products", redirect_uri: appBase + "/auth/callback" });
    const redirect = await visit(`${archway}/admin/oauth/authorize?${fields}`);
    assert.equal(redirect.status, 303);
    const code = new URL(redirect.headers.get("location")!).searchParams.get("code");
    assert.ok(code);
    return code;
  }

  test("client credentials require an installation", async () => {
    assert.equal((await grant({ grant_type: "client_credentials" })).status, 400);
  });

  test("offline: begin, sign in, consent, callback, then a GraphQL call with the token the library got", async () => {
    const { session } = await install();
    assert.ok(session);
    assert.equal(session.isOnline, false);
    assert.match(session.accessToken!, /^cmat_[0-9a-f]{32}$/);
    assert.equal(session.scope, "read_products,write_inventory");
    const out = await gql(session, "{ currentAppInstallation { accessScopes { handle } app { title apiKey } } products(first: 1) { nodes { id } } }");
    assert.equal((out as Json).errors, undefined);
    assert.deepEqual((out as Json).data.currentAppInstallation.accessScopes.map((s: Json) => s.handle), ["read_products", "write_inventory"]);
    assert.equal((out as Json).data.currentAppInstallation.app.apiKey, clientId);
    assert.ok((out as Json).data.products.nodes.length > 0);

    // REST: the granted scopes, as Shopify's access_scopes.json answers them.
    const scopes = await fetch(`${archway}/admin/oauth/access_scopes.json`, { headers: { "x-shopify-access-token": session.accessToken! } });
    assert.deepEqual(await scopes.json(), { access_scopes: [{ handle: "read_products" }, { handle: "write_inventory" }] });
    assert.equal((await fetch(`${archway}/admin/oauth/access_scopes.json`, { headers: { "x-shopify-access-token": "cmat_" + "0".repeat(32) } })).status, 401);
    // A scope the app was not granted is denied in the library's own client too.
    const denied = await gql(session, "{ orders(first: 1) { nodes { id } } }").catch((e) => e);
    assert.match(JSON.stringify(denied), /ACCESS_DENIED/);
  });

  test("an offline token acts for the person who installed it, under that person's principal, so they cannot approve what their app asks", async () => {
    const second = await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Owner, second key", principalOf: owner.id });
    assert.equal((await ownerApi("POST", `/apps/${appId}/uninstall`, {})).status, 200);
    const { session } = await install({ asKey: second.key });
    const grant = await resolveAppToken(t.db, session!.accessToken!);
    assert.ok(grant);
    assert.equal(grant.installedByKey, second.id);
    assert.equal(appCredential(grant).actor.principalId, owner.id, "the second key and the first are one person");
    jars.delete(archway); // the next test signs in with the first key again
  });

  test("an install of what the app already holds goes straight back to it, without a consent screen", async () => {
    const before = (await t.pool.query("select count(*)::int as n from base.cm__app_installations where org_id = $1", [orgId])).rows[0].n;
    const { session } = await install();
    assert.match(session!.accessToken!, /^cmat_/);
    assert.equal((await t.pool.query("select count(*)::int as n from base.cm__app_installations where org_id = $1", [orgId])).rows[0].n, before, "one installation, not two");
  });

  test("a new offline token replaces the old one", async () => {
    const first = (await install()).session!.accessToken!;
    const second = (await install()).session!.accessToken!;
    assert.notEqual(first, second);
    assert.equal((await fetch(`${archway}/admin/oauth/access_scopes.json`, { headers: { "x-shopify-access-token": first } })).status, 401);
    assert.equal((await fetch(`${archway}/admin/oauth/access_scopes.json`, { headers: { "x-shopify-access-token": second } })).status, 200);
  });

  test("client credentials rotate only short-lived access and respect the installation's scopes and expiry", async () => {
    const legacy = lastSession!.accessToken!;
    const request = { grant_type: "client_credentials" };
    assert.equal((await grant({ ...request, client_secret: "wrong" })).status, 400);
    const malformed = await fetch(`${archway}/admin/oauth/access_token`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: clientId, client_secret: [clientSecret], ...request }),
    });
    assert.equal(malformed.status, 400);
    const res = await grant(request);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const first = await res.json() as Json;
    assert.deepEqual(Object.keys(first).sort(), ["access_token", "expires_in", "scope"]);
    assert.equal(first.scope, "read_products,write_inventory");
    assert.equal(first.expires_in, 86399);
    assert.equal((await scopes(first.access_token)).status, 200);
    const second = await (await grant(request)).json() as Json;
    assert.equal((await scopes(first.access_token)).status, 401);
    assert.equal((await scopes(second.access_token)).status, 200);
    const row = await t.pool.query("update base.cm__app_tokens set expires_at = now() where org_id = $1 and token_sha256 = $2 and expires_at between now()+interval '23 hours 59 minutes' and now()+interval '24 hours' returning id", [orgId, hashToken(second.access_token)]);
    assert.equal(row.rowCount, 1);
    const expired = await fetch(`${archway}/admin/api/2026-10/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": second.access_token }, body: JSON.stringify({ query: "{ shop { name } }" }) });
    assert.equal(expired.status, 401);
    assert.equal((await scopes(legacy)).status, 200);
  });

  test("a code can request a refreshable grant, with single-use rotation after the access token expires", async () => {
    const legacy = lastSession!.accessToken!;
    const code = await freshCode();
    const issued = await grant({ grant_type: "authorization_code", code, expiring: "1" });
    assert.equal(issued.status, 200);
    assert.equal((await grant({ code, expiring: "1" })).status, 400);
    const pair = await issued.json() as Json;
    assert.equal(pair.expires_in, 3600);
    assert.equal(pair.refresh_token_expires_in, 7776000);
    assert.ok(pair.refresh_token.length >= 32);
    assert.equal((await scopes(pair.refresh_token)).status, 401);
    assert.equal((await scopes(pair.access_token)).status, 200);
    assert.equal((await grant({ grant_type: "refresh_token", refresh_token: pair.refresh_token, client_secret: "wrong" })).status, 400);
    const row = await t.pool.query("update base.cm__app_tokens set expires_at = now() where org_id = $1 and token_sha256 = $2 and refresh_token_sha256 = $3 and refresh_expires_at > now()+interval '89 days' returning id", [orgId, hashToken(pair.access_token), hashToken(pair.refresh_token)]);
    assert.equal(row.rowCount, 1);
    assert.equal((await scopes(pair.access_token)).status, 401);
    const attempts = await Promise.all([refresh(pair.refresh_token), refresh(pair.refresh_token)]);
    assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 400]);
    const ok = attempts.find((r) => r.ok)!;
    assert.equal(ok.headers.get("cache-control"), "no-store");
    const next = await ok.json() as Json;
    assert.equal(next.scope, pair.scope);
    assert.equal(next.expires_in, 3600);
    assert.equal(next.refresh_token_expires_in, 7776000);
    assert.ok(next.refresh_token !== pair.refresh_token);
    assert.equal((await refresh(pair.refresh_token)).status, 400);
    assert.equal((await scopes(next.access_token)).status, 200);
    const rotated = await (await refresh(next.refresh_token)).json() as Json;
    assert.equal((await scopes(next.access_token)).status, 401);
    assert.equal((await scopes(rotated.access_token)).status, 200);
    await t.pool.query("update base.cm__app_tokens set refresh_expires_at = now() where org_id = $1 and token_sha256 = $2", [orgId, hashToken(rotated.access_token)]);
    assert.equal((await refresh(rotated.refresh_token)).status, 400);
    const captured = logs.join("");
    for (const secret of [clientSecret, legacy, pair.access_token, pair.refresh_token, next.access_token, next.refresh_token, rotated.access_token, rotated.refresh_token]) {
      assert.ok(!captured.includes(secret), "no credentials appear in logs");
    }
    assert.equal((await scopes(legacy)).status, 200);
  });

  test("more scopes need the merchant again: the consent screen shows, Cancel sends error=access_denied, Install tells the app (app/scopes_update)", async () => {
    const q = (await ownerApi("PATCH", `/apps/${appId}`, { expectedVersion: appVersion, scopes: ["read_products", "write_inventory", "read_orders"] }));
    assert.equal(q.status, 200, JSON.stringify(q.json));
    shopify = shopifyApi({
      apiKey: clientId, apiSecretKey: clientSecret, scopes: ["read_products", "write_inventory", "read_orders"], hostName: appBase.replace("http://", ""), hostScheme: "http",
      apiVersion: ApiVersion.October26, isEmbeddedApp: false, logger: { level: 0 as never, httpRequests: false },
    });
    const cancelled = await install({ decision: "cancel" });
    assert.match(cancelled.returnTo, /error=access_denied/);
    const oldScopes = await t.pool.query("select granted_scopes from base.cm__app_installations where org_id = $1 and uninstalled_at is null", [orgId]);
    assert.equal(oldScopes.rows[0].granted_scopes.includes("read_orders"), false, "declining changed nothing");
    const { session } = await install();
    assert.equal(session!.scope, "read_products,write_inventory,read_orders");
    const topics = await t.pool.query("select topic, audience_installation_id from base.cm__outbox where org_id = $1 and topic = 'app/scopes_update'", [orgId]);
    assert.equal(topics.rowCount, 1);
    assert.ok(topics.rows[0].audience_installation_id);
    const out = await gql(session!, "{ orders(first: 1) { nodes { id } } }");
    assert.equal((out as Json).errors, undefined);
  });

  test("online: the library gets a token that expires and names the person who approved", async () => {
    const { session } = await install({ online: true });
    assert.equal(session!.isOnline, true);
    assert.match(session!.accessToken!, /^cmua_[0-9a-f]{32}$/);
    assert.ok(session!.expires && session!.expires.getTime() > Date.now() + 23 * 3600_000);
    assert.equal(session!.onlineAccessInfo!.associated_user.id, userIdOf(owner.id));
    assert.equal(session!.onlineAccessInfo!.associated_user.account_owner, true);
    const out = await gql(session!, "{ shop { name } }");
    assert.equal((out as Json).errors, undefined);
    // The governed write names the app and the person.
    const made = await gql(session!, "mutation { tagsAdd(id: \"gid://shopify/Product/1\", tags: [\"x\"]) { userErrors { message } } }").catch((e) => e);
    assert.match(JSON.stringify(made), /ACCESS_DENIED/, "write_products was never granted");
    await t.pool.query("update base.cm__app_tokens set expires_at = now() - interval '1 second' where org_id = $1 and token_sha256 = encode(sha256($2::bytea), 'hex')", [orgId, Buffer.from(session!.accessToken!)]);
    assert.equal((await fetch(`${archway}/admin/oauth/access_scopes.json`, { headers: { "x-shopify-access-token": session!.accessToken! } })).status, 401, "an expired online token is refused");
  });

  test("token exchange: a session token signed with the client secret becomes an offline or an online token", async () => {
    const jwt = (claims: Json, secret = clientSecret) => {
      const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const head = `${enc({ alg: "HS256", typ: "JWT" })}.${enc(claims)}`;
      return `${head}.${createHmac("sha256", secret).update(head).digest("base64url")}`;
    };
    const claims = (sub: string) => ({
      iss: `https://${SHOP}/admin`, dest: `https://${SHOP}`, aud: clientId, sub, exp: Math.floor(Date.now() / 1000) + 60, nbf: Math.floor(Date.now() / 1000) - 5, iat: Math.floor(Date.now() / 1000), jti: crypto.randomUUID(), sid: "s",
    });
    const offline = await shopify.auth.tokenExchange({ shop: SHOP, sessionToken: jwt(claims("1")), requestedTokenType: "urn:shopify:params:oauth:token-type:offline-access-token" as never });
    assert.match(offline.session.accessToken!, /^cmat_/);
    const exchanged = await fetch(`${archway}/admin/oauth/access_token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      client_id: clientId, client_secret: clientSecret, grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: jwt(claims("1")),
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token", requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token", expiring: true,
    }) });
    assert.equal(exchanged.status, 200);
    const pair = await exchanged.json() as Json;
    assert.equal(pair.expires_in, 3600);
    assert.equal((await refresh(pair.refresh_token)).status, 200);
    assert.equal((await scopes(offline.session.accessToken!)).status, 200);
    // The app signs its own session tokens here, so it gets an online token only for a person who approved it for their own use.
    const asOwner = await shopify.auth.tokenExchange({ shop: SHOP, sessionToken: jwt(claims(String(userIdOf(owner.id)))), requestedTokenType: "urn:shopify:params:oauth:token-type:online-access-token" as never });
    assert.equal(asOwner.session.onlineAccessInfo!.associated_user.account_owner, true, "the owner approved it in the online install test");
    const refusedStaff = await fetch(`${archway}/admin/oauth/access_token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      client_id: clientId, client_secret: clientSecret, grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: jwt(claims(String(userIdOf(staff.id)))), subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
      requested_token_type: "urn:shopify:params:oauth:token-type:online-access-token",
    }) });
    assert.equal(refusedStaff.status, 400, "staff never approved the app, so the app cannot name them");
    // Only an owner can approve an install today, so stand in for a staff member's approval with the token such an approval leaves.
    const [live] = (await t.pool.query("select id from base.cm__app_installations where org_id = $1 and uninstalled_at is null", [orgId])).rows;
    await issueToken(t.db, orgId, live.id, "online", { user: { keyId: staff.id, display: "Staff", role: "staff" } });
    const asStaff = await shopify.auth.tokenExchange({ shop: SHOP, sessionToken: jwt(claims(String(userIdOf(staff.id)))), requestedTokenType: "urn:shopify:params:oauth:token-type:online-access-token" as never });
    assert.match(asStaff.session.accessToken!, /^cmua_/);
    assert.equal(asStaff.session.onlineAccessInfo!.associated_user.account_owner, false);
    assert.equal(asStaff.session.onlineAccessInfo!.associated_user_scope, "read_products,write_inventory,read_orders");
    // A person this shop does not have, a token for another app, and a wrong signature are refused.
    for (const bad of [jwt(claims("999999999999")), jwt({ ...claims("1"), aud: "0".repeat(32) }), jwt(claims("1"), "cmss_" + "1".repeat(32))]) {
      const res = await fetch(`${archway}/admin/oauth/access_token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        client_id: clientId, client_secret: clientSecret, grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: bad, subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
        requested_token_type: "urn:shopify:params:oauth:token-type:online-access-token",
      }) });
      assert.equal(res.status, 400);
    }
  });

  // A per-user grant lets the app act as the signed-in person, so holding the scopes is not enough to skip the screen: the person must have
  // approved the app for their own use, and that approval ends when their online tokens are revoked.
  const perUserAuthorize = () => `${archway}/admin/oauth/authorize?${new URLSearchParams({ client_id: clientId, scope: "read_products", redirect_uri: `${appBase}/auth/callback`, state: "csrf123", "grant_options[]": "per-user" })}`;
  const exchangeOnline = (sub: string) => {
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const s = Math.floor(Date.now() / 1000);
    const head = `${enc({ alg: "HS256", typ: "JWT" })}.${enc({ iss: `https://${SHOP}/admin`, dest: `https://${SHOP}`, aud: clientId, sub, exp: s + 60, nbf: s - 5, iat: s, jti: crypto.randomUUID(), sid: "s" })}`;
    return fetch(`${archway}/admin/oauth/access_token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
      client_id: clientId, client_secret: clientSecret, grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: `${head}.${createHmac("sha256", clientSecret).update(head).digest("base64url")}`,
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token", requested_token_type: "urn:shopify:params:oauth:token-type:online-access-token",
    }) });
  };

  test("a per-user grant shows the consent screen to an owner who never approved the app for their own use, though it holds the scopes", async () => {
    const other = await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Second owner" });
    jars.delete(archway);
    await signIn(other.key, "/admin/orders");
    const page = await visit(perUserAuthorize());
    assert.equal(page.status, 200, page.headers.get("location") ?? "");
    assert.match(await page.text(), /act as you/);
    // The owner who approved it in the online install test still goes straight back.
    jars.delete(archway);
    await signIn(owner.key, "/admin/orders");
    assert.equal((await visit(perUserAuthorize())).status, 303);
  });

  test("once a person's online tokens are revoked, token exchange no longer mints one for them and the screen asks again", async () => {
    assert.equal((await exchangeOnline(String(userIdOf(owner.id)))).status, 200, "approved before the revocation");
    await t.pool.query("update base.cm__app_tokens set revoked_at = now() where org_id = $1 and kind = 'online' and user_key_id = $2 and revoked_at is null", [orgId, owner.id]);
    const res = await exchangeOnline(String(userIdOf(owner.id)));
    assert.equal(res.status, 400, await res.clone().text());
    jars.delete(archway);
    await signIn(owner.key, "/admin/orders");
    assert.equal((await visit(perUserAuthorize())).status, 200);
  });

  test("refused: a wrong secret, a used code, an address the app did not list, an unknown scope, staff, a foreign form post", async () => {
    const token = (body: Json) => fetch(`${archway}/admin/oauth/access_token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal((await token({ client_id: clientId, client_secret: "cmss_" + "0".repeat(32), code: "x".repeat(32) })).status, 400);
    assert.equal((await token({ client_id: clientId, client_secret: clientSecret, code: "0".repeat(32) })).status, 400);
    assert.equal((await token({ client_id: clientId, client_secret: clientSecret, code: "0".repeat(32), expiring: "1" })).status, 400);
    const secretless = await token({ client_id: "f".repeat(32), client_secret: clientSecret, code: "0".repeat(32) });
    assert.equal(secretless.status, 401, "a client id no shop knows names no shop");

    const base = `${archway}/admin/oauth/authorize?client_id=${clientId}&scope=read_products&state=s&redirect_uri=`;
    assert.equal((await visit(`${base}${encodeURIComponent("https://evil.example.com/cb")}`)).status, 400);
    assert.equal((await visit(`${archway}/admin/oauth/authorize?client_id=${clientId}&scope=read_nothing&redirect_uri=${encodeURIComponent(`${appBase}/auth/callback`)}`)).status, 400);
    assert.equal((await visit(`${archway}/admin/oauth/authorize?client_id=${"e".repeat(32)}&scope=read_products&redirect_uri=x`)).status, 404);

    // A second code use: the first exchange spends it.
    const start = await visit(`${appBase}/auth`);
    const authorize = local(start.headers.get("location")!);
    await signIn(owner.key, new URL(authorize).pathname);
    const consent = await visit(authorize);
    const form = new URL(authorize).searchParams;
    const fields = { client_id: clientId, scope: form.get("scope")!, redirect_uri: form.get("redirect_uri")!, state: form.get("state")!, shop: SHOP, per_user: "0", decision: "install" };
    const foreign = await visit(`${archway}/admin/oauth/authorize`, { method: "POST", body: new URLSearchParams(fields), headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example.com", "sec-fetch-site": "cross-site" } });
    assert.equal(foreign.status, 403);
    void consent;
    const back = await post(`${archway}/admin/oauth/authorize`, fields);
    const code = new URL(back.headers.get("location")!).searchParams.get("code")!;
    assert.equal((await token({ client_id: clientId, client_secret: clientSecret, code })).status, 200);
    assert.equal((await token({ client_id: clientId, client_secret: clientSecret, code })).status, 400);

    // Staff may not install an app.
    jars.delete(archway);
    await signIn(staff.key, "/admin/orders");
    assert.equal((await visit(authorize)).status, 403);
  });

  test("a tampered redirect is caught by the library: the hmac covers the code, the shop and the state", async () => {
    jars.delete(appBase); jars.delete(archway);
    const start = await visit(`${appBase}/auth`);
    const authorize = local(start.headers.get("location")!);
    await signIn(owner.key, new URL(authorize).pathname + new URL(authorize).search);
    const consent = await visit(authorize);
    if (consent.status === 303) {
      const url = new URL(consent.headers.get("location")!);
      url.searchParams.set("state", "tampered");
      assert.equal((await visit(url.toString())).status, 500);
      return;
    }
    const q = new URL(authorize).searchParams;
    const back = await post(`${archway}/admin/oauth/authorize`, { client_id: clientId, scope: q.get("scope")!, redirect_uri: q.get("redirect_uri")!, state: q.get("state")!, shop: SHOP, per_user: "0", decision: "install" });
    const url = new URL(back.headers.get("location")!);
    url.searchParams.set("shop", "other.myshopify.com");
    const res = await visit(url.toString());
    assert.equal(res.status, 500, "the library refused the callback");
  });

  test("another shop's installed custom app cannot use this shop's secret or trade its refresh token", async () => {
    const other = await seedShop(t.db);
    const sealed = sealSecret(other.orgId, "webhooks.signingKey", WEBHOOK_KEY, "e2e");
    await t.db.insert(shopSecrets).values({ orgId: other.orgId, name: sealed.name, keyId: sealed.keyId, ciphertext: sealed.ciphertext });
    const custom = await withTx(t.db, async (tx) => {
      const app = await createApp(tx, other.orgId, { kind: "custom", title: "Second shop", scopes: ["read_orders"] }, "Owner");
      const { token } = await installApp(tx, other.orgId, app.id, [], { display: "Owner", keyId: null }, { merge: false });
      return { app, legacy: token!.token };
    }, { orgId: other.orgId });
    const { app } = custom;
    assert.equal((await grant({ client_id: app.clientId, grant_type: "client_credentials" })).status, 400);
    const credentials = { client_id: app.clientId, client_secret: clientSecretOf(WEBHOOK_KEY, other.orgId, app.id, app.secretVersion) };
    const second = await (await grant({ ...credentials, grant_type: "client_credentials" })).json() as Json;
    assert.equal(second.scope, "read_orders");
    assert.equal((await resolveAppToken(t.db, second.access_token))?.orgId, other.orgId);
    assert.equal((await scopes(custom.legacy)).status, 200);
    const { session } = await install({ asKey: owner.key });
    const code = await freshCode();
    const pair = await (await grant({ expiring: "1", code })).json() as Json;
    assert.equal((await grant({ ...credentials, grant_type: "refresh_token", refresh_token: pair.refresh_token })).status, 400);
    assert.equal((await refresh(pair.refresh_token)).status, 200);
    assert.equal((await scopes(session!.accessToken!)).status, 200);
  });

  test("the app is told with a signed webhook (checked by the library) when it is uninstalled with its own token", async () => {
    const { session } = await install();
    const subscribe = await gql(session!, "mutation { webhookSubscriptionCreate(topic: APP_UNINSTALLED, webhookSubscription: { uri: \"https://app.example.com/webhooks\", format: JSON }) { webhookSubscription { id topic } userErrors { message code } } }");
    assert.deepEqual((subscribe as Json).data.webhookSubscriptionCreate.userErrors, [], JSON.stringify(subscribe));
    const code = await freshCode();
    const pair = await (await grant({ expiring: "true", code })).json() as Json;
    assert.ok(pair.refresh_token);
    const gone = await fetch(`${archway}/admin/api_permissions/current.json`, { method: "DELETE", headers: { "x-shopify-access-token": session!.accessToken! } });
    assert.equal(gone.status, 200);
    assert.equal((await grant({ grant_type: "client_credentials" })).status, 400);
    assert.equal((await refresh(pair.refresh_token)).status, 400);
    assert.equal((await fetch(`${archway}/admin/oauth/access_scopes.json`, { headers: { "x-shopify-access-token": session!.accessToken! } })).status, 401);
    assert.equal((await fetch(`${archway}/admin/api/2026-10/graphql.json`, { method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": session!.accessToken! }, body: JSON.stringify({ query: "{ shop { name } }" }) })).status, 401);

    await settleWebhookDeliveries();
    const config: EventsConfig = { key: WEBHOOK_KEY, allowInsecure: false, shopDomain: SHOP, inline: false };
    const captured: { body: string; headers: Record<string, string> }[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => { captured.push({ body: String(init.body), headers: init.headers as Record<string, string> }); return new Response("", { status: 200 }); }) as unknown as typeof globalThis.fetch;
    // The server already tried the address in the background (it is not reachable from here), so ask again once the retry is due.
    await deliverWebhooks(t.db, { ...config, onlyOrgId: orgId }, { fetch: fetcher, now: new Date(Date.now() + 3600_000) });
    assert.equal(captured.length, 1);
    const replay = await fetch(`${appBase}/webhooks`, { method: "POST", headers: captured[0].headers, body: captured[0].body });
    assert.equal(replay.status, 200);
    assert.equal(lastWebhook.valid, true, JSON.stringify(lastWebhook));
    assert.equal(lastWebhook.topic, "APP_UNINSTALLED", "the library names the topic in its GraphQL form");
    assert.equal(lastWebhook.domain, SHOP);

    // Installing again after an uninstall is a fresh installation with a fresh token.
    const again = await install();
    assert.match(again.session!.accessToken!, /^cmat_/);
    assert.notEqual(again.session!.accessToken, session!.accessToken);
    assert.equal((await refresh(pair.refresh_token)).status, 400);
  });

  test("OAuth authorize and access_token endpoints reject oversized bodies with HTTP 413", async () => {
    const oversizedPad = "x".repeat(20_000);
    const oversizeAuth = await fetch(`${archway}/admin/oauth/authorize`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: archway, "sec-fetch-site": "same-origin" },
      body: `client_id=${clientId}&state=${oversizedPad}`,
    });
    assert.equal(oversizeAuth.status, 413);

    const oversizeTokenJson = await fetch(`${archway}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, pad: oversizedPad }),
    });
    assert.equal(oversizeTokenJson.status, 413);

    const oversizeTokenForm = await fetch(`${archway}/admin/oauth/access_token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `client_id=${clientId}&client_secret=${clientSecret}&pad=${oversizedPad}`,
    });
    assert.equal(oversizeTokenForm.status, 413);
  });
});
