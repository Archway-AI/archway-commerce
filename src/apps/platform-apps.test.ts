// GR-19: a platform app is registered once by the platform credential and installed on many shops. Each shop's installation, tokens and webhook
// subscriptions are its own (tenant rows under forced row-level security); what the shops share is the app's client id and its one derived client
// secret, which only the platform holds. Run under the restricted role too: TEST_APP_ROLE=restricted node --import ./src/db/test-app-role.ts --test <this file>.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import type { Hono } from "hono";
import { sql } from "drizzle-orm";
import { testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { assertRestricted, grantAppRole, restrictedConnection } from "../db/rls-test-support.ts";
import { deliverWebhooks, settleWebhookDeliveries } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { staticOutputWasm } from "../functions/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { clientSecretOf, platformClientSecretOf } from "./secrets.ts";
import { SHOP_REDACT_DELAY_MS } from "./compliance.ts";
import { issueAuthCode, resolveAppToken } from "./store.ts";
import type { AppRow } from "./store.ts";

type Json = any;
const PLATFORM_KEY = "cmplat_" + randomBytes(32).toString("base64url");
const WEBHOOK_KEY = "platform-apps-webhook-key-not-a-secret";
const COMPLIANCE = { "customers/data_request": "https://first-party.example.com/c/data", "customers/redact": "https://first-party.example.com/c/redact", "shop/redact": "https://first-party.example.com/s/redact" };
const ENV_KEYS = ["TRUST_PROXY", "ARCHWAY_PLATFORM_ADMIN_KEY", "ARCHWAY_WEBHOOK_KEY", "ARCHWAY_SECRETS_KEY", "ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX"] as const;

describe("platform apps (GR-19): one registration, many shops, one shared secret only the platform holds", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Hono;
  const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
  type Shop = { orgId: string; staffKey: string; myshopifyDomain: string };
  let shopA: Shop;
  let shopB: Shop;
  let shopC: Shop;
  let platformApp: Json;
  let clientSecret: string;
  const tokens: Record<string, string> = {};

  const platform = async (method: string, path: string, body?: unknown, key = randomUUID()) => {
    const res = await app.request(`/admin/v1/platform${path}`, {
      method, headers: { authorization: `Bearer ${PLATFORM_KEY}`, "content-type": "application/json", "idempotency-key": key },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as Json, headers: res.headers };
  };
  const owner = async (shop: Shop, method: string, path: string, body?: unknown) => {
    const res = await app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method, headers: { authorization: `Bearer ${shop.staffKey}`, "content-type": "application/json", "idempotency-key": randomUUID() },
      ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const tokenRequest = async (form: Record<string, string>, host = "localhost") => {
    const res = await app.request(`http://${host}/admin/oauth/access_token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Json };
  };
  const newShop = async (handle: string): Promise<Shop> => {
    const made = await platform("POST", "/shops", { name: `Shop ${handle}`, handle });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    return { orgId: made.json.orgId, staffKey: made.json.staffKey, myshopifyDomain: made.json.myshopifyDomain };
  };

  before(async () => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    process.env.TRUST_PROXY = "true";
    process.env.ARCHWAY_PLATFORM_ADMIN_KEY = PLATFORM_KEY;
    process.env.ARCHWAY_WEBHOOK_KEY = WEBHOOK_KEY;
    process.env.ARCHWAY_SECRETS_KEY = Buffer.alloc(32, 9).toString("base64");
    delete process.env.ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX;
    t = await testDatabase("platformapps");
    app = await createShopApp(t.db) as unknown as Hono;
    const run = randomBytes(4).toString("hex");
    shopA = await newShop(`plat-a-${run}`);
    shopB = await newShop(`plat-b-${run}`);
    shopC = await newShop(`plat-c-${run}`);
  });
  after(async () => {
    await settleWebhookDeliveries();
    for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    await t?.drop();
  });

  test("only the platform credential reaches the catalogue", async () => {
    const res = await app.request("/admin/v1/platform/apps", { headers: { authorization: `Bearer ${shopA.staffKey}` } });
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("cache-control"), "no-store");
  });

  test("create: one client id and one derived client secret, shown once; reads and a replay never show it", async () => {
    const key = randomUUID();
    const body = { handle: "first-party", title: "First party", scopes: ["read_products", "read_customers"], redirectUrls: ["https://first-party.example.com/auth/callback"], developerName: "Archway", complianceUrls: COMPLIANCE };
    const made = await platform("POST", "/apps", body, key);
    assert.equal(made.status, 201, JSON.stringify(made.json));
    platformApp = made.json.app;
    clientSecret = made.json.clientSecret;
    assert.match(platformApp.clientId, /^[0-9a-f]{32}$/);
    assert.equal(clientSecret, platformClientSecretOf(WEBHOOK_KEY, platformApp.id, 1), "derived from the server's key over the platform org");
    assert.equal(made.headers.get("cache-control"), "no-store");
    const replay = await platform("POST", "/apps", body, key);
    assert.equal(replay.status, 201);
    assert.equal(replay.json.app.id, platformApp.id);
    assert.equal(replay.json.clientSecret, undefined, "a replay shows the secret no second time");
    const list = await platform("GET", "/apps");
    const one = await platform("GET", "/apps/first-party");
    assert.deepEqual(list.json.apps.map((a: Json) => a.handle), ["first-party"]);
    assert.equal(one.json.app.clientId, platformApp.clientId);
    assert.doesNotMatch(JSON.stringify([list.json, one.json]), /cmss_/);
    assert.equal((await platform("GET", "/apps/nope")).status, 404);
    const taken = await platform("POST", "/apps", { handle: "first-party", title: "Again" });
    assert.equal(taken.status, 409);
    assert.match(JSON.stringify(taken.json), /TAKEN/);
    assert.equal((await platform("POST", "/apps", { handle: "Bad Handle", title: "x" })).status, 400);
  });

  test("update: guarded by the version; the handle cannot change", async () => {
    const stale = await platform("PATCH", "/apps/first-party", { expectedVersion: platformApp.version + 1, title: "Renamed" });
    assert.equal(stale.status, 409, JSON.stringify(stale.json));
    assert.equal((await platform("PATCH", "/apps/first-party", { expectedVersion: platformApp.version, handle: "other" })).status, 400);
    const ok = await platform("PATCH", "/apps/first-party", { expectedVersion: platformApp.version, title: "First party app" });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.app.title, "First party app");
    assert.equal(ok.json.app.version, platformApp.version + 1);
    platformApp = ok.json.app;
  });

  test("install on two shops: each gets its own row, installation and token, shown once; a second install is idempotent", async () => {
    for (const shop of [shopA, shopB]) {
      const done = await platform("POST", `/shops/${shop.orgId}/apps/first-party/install`, {});
      assert.equal(done.status, 200, JSON.stringify(done.json));
      assert.equal(done.json.orgId, shop.orgId);
      assert.equal(done.json.clientId, platformApp.clientId);
      assert.equal(done.json.created, true);
      assert.deepEqual(done.json.grantedScopes, ["read_products", "read_customers"]);
      assert.match(done.json.accessToken, /^cmat_[0-9a-f]{32}$/);
      tokens[shop.orgId] = done.json.accessToken;
      const again = await platform("POST", `/shops/${shop.orgId}/apps/first-party/install`, {});
      assert.equal(again.status, 200);
      assert.equal(again.json.created, false);
      assert.equal(again.json.appId, done.json.appId);
      assert.equal(again.json.accessToken, undefined, "no second token");
    }
    assert.notEqual(tokens[shopA.orgId], tokens[shopB.orgId]);
    const a = await resolveAppToken(t.db, tokens[shopA.orgId]!);
    const b = await resolveAppToken(t.db, tokens[shopB.orgId]!);
    assert.equal(a?.orgId, shopA.orgId);
    assert.equal(b?.orgId, shopB.orgId);
    assert.notEqual(a?.installationId, b?.installationId);
    assert.equal(a?.clientId, platformApp.clientId, "the app is known by the platform's client id in every shop");
    const rows = await t.pool.query("select org_id, client_id, platform_app_id from base.cm__apps where platform_app_id = $1 order by org_id", [platformApp.id]);
    assert.equal(rows.rows.length, 2);
    for (const r of rows.rows) assert.equal(r.client_id, `plat_${platformApp.id}_${r.org_id}`, "the row's own client id is internal");
    // A token is its own shop's only: the scopes endpoint answers each shop's token from that shop.
    for (const shop of [shopA, shopB]) {
      const res = await app.request("/admin/oauth/access_scopes.json", { headers: { "x-shopify-access-token": tokens[shop.orgId]! } });
      assert.equal(res.status, 200);
    }
    // A subset of the asked scopes is allowed; a scope the app does not ask for is not.
    const extra = await platform("POST", `/shops/${shopC.orgId}/apps/first-party/install`, { scopes: ["write_orders"] });
    assert.equal(extra.status, 400, JSON.stringify(extra.json));
    assert.equal((await platform("POST", `/shops/${randomUUID()}/apps/first-party/install`, {})).status, 404);
    assert.equal((await platform("POST", `/shops/${shopA.orgId}/apps/nope/install`, {})).status, 404);
  });

  test("SECURITY: a shop owner sees the app but can neither read nor rotate its shared secret, nor change it", async () => {
    const listed = await owner(shopA, "GET", "/apps");
    assert.equal(listed.status, 200);
    const mine = listed.json.apps.find((a: Json) => a.platformApp?.handle === "first-party");
    assert.ok(mine, JSON.stringify(listed.json));
    assert.equal(mine.clientId, platformApp.clientId);
    const secret = await owner(shopA, "GET", `/apps/${mine.id}/secret`);
    assert.equal(secret.status, 403, JSON.stringify(secret.json));
    assert.match(JSON.stringify(secret.json), /PLATFORM_MANAGED/);
    assert.doesNotMatch(JSON.stringify(secret.json), /cmss_/);
    assert.equal((await owner(shopA, "POST", `/apps/${mine.id}/rotate-secret`, { expectedVersion: mine.version })).status, 403);
    assert.equal((await owner(shopA, "PATCH", `/apps/${mine.id}`, { expectedVersion: mine.version, redirectUrls: ["https://evil.example.com/cb"] })).status, 403);
    // The shop's own app (signed with the shop's own stored key) still reveals its own secret, which is not the platform's.
    assert.equal((await owner(shopA, "POST", "/settings/secrets", { name: "webhooks.signingKey", value: "shop-a-own-signing-key" })).status, 200);
    const own = await owner(shopA, "POST", "/apps", { title: "Own", kind: "custom", scopes: ["read_products"] });
    assert.equal(own.status, 201, JSON.stringify(own.json));
    assert.equal(own.json.clientSecret, clientSecretOf("shop-a-own-signing-key", shopA.orgId, own.json.app.id, 1));
    assert.notEqual(own.json.clientSecret, clientSecret);
    const ownSecret = await owner(shopA, "GET", `/apps/${own.json.app.id}/secret`);
    assert.equal(ownSecret.status, 200);
  });

  test("OAuth: the platform's client id and secret get a token for the shop the request names, and only where the app is installed", async () => {
    const base = { client_id: platformApp.clientId, client_secret: clientSecret, grant_type: "client_credentials" };
    for (const shop of [shopA, shopB]) {
      const res = await tokenRequest({ ...base, shop: shop.myshopifyDomain });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal((await resolveAppToken(t.db, res.json.access_token))?.orgId, shop.orgId);
    }
    // The shop's permanent domain as the request's host names it too (Shopify's apps post to https://{shop}/admin/oauth/access_token).
    const byHost = await tokenRequest(base, shopB.myshopifyDomain);
    assert.equal(byHost.status, 200, JSON.stringify(byHost.json));
    assert.equal((await resolveAppToken(t.db, byHost.json.access_token))?.orgId, shopB.orgId);
    // A host and a shop that disagree name nothing; so does a shop where the app is not installed, or no shop at all.
    assert.equal((await tokenRequest({ ...base, shop: shopA.myshopifyDomain }, shopB.myshopifyDomain)).status, 401);
    assert.equal((await tokenRequest({ ...base, shop: shopC.myshopifyDomain })).status, 401);
    assert.equal((await tokenRequest(base)).status, 401);
    // The wrong secret, or a shop's own key derivation of it, is refused.
    assert.equal((await tokenRequest({ ...base, client_secret: "cmss_" + "0".repeat(32), shop: shopA.myshopifyDomain })).status, 400);
    const shopDerived = clientSecretOf(WEBHOOK_KEY, shopA.orgId, platformApp.id, 1);
    assert.equal((await tokenRequest({ ...base, client_secret: shopDerived, shop: shopA.myshopifyDomain })).status, 400);
  });

  test("SECURITY (row-level security): a shop-bound or unbound app login reads the catalogue but cannot insert, update or delete it (42501)", async () => {
    const role = `commerce_platform_apps_${randomBytes(6).toString("hex")}`;
    const password = randomBytes(24).toString("hex");
    await t.pool.query(`create role ${role} login nosuperuser nobypassrls password '${password}'`);
    const restricted = restrictedConnection(t.url, role, password, 2);
    try {
      await grantAppRole(t.pool, role);
      await assertRestricted(restricted.pool, role);
      const refused = { code: "42501" };
      const attempt = (tx: Parameters<Parameters<typeof withTx>[1]>[0], statement: ReturnType<typeof sql>) =>
        tx.transaction((sp) => sp.execute(statement)).catch((e: { cause?: unknown }) => { throw e.cause ?? e; });
      for (const orgId of [shopA.orgId, undefined]) {
        await withTx(restricted.db, async (tx) => {
          const read = await tx.execute(sql`select client_id from base.cm__platform_apps where id = ${platformApp.id} for share`);
          assert.deepEqual(read.rows, [{ client_id: platformApp.clientId }], `${orgId ?? "unbound"}: the catalogue is readable and lockable`);
          await assert.rejects(attempt(tx, sql`insert into base.cm__platform_apps (id, handle, title, client_id) values (${randomUUID()}, 'intruder', 'Intruder', ${randomBytes(16).toString("hex")})`), refused);
          await assert.rejects(attempt(tx, sql`update base.cm__platform_apps set redirect_urls = '{https://evil.example.com/cb}' where id = ${platformApp.id}`), refused);
          await assert.rejects(attempt(tx, sql`delete from base.cm__platform_apps where id = ${platformApp.id}`), refused);
        }, orgId ? { orgId } : undefined);
      }
      const [row] = (await t.pool.query("select title, redirect_urls from base.cm__platform_apps where id = $1", [platformApp.id])).rows;
      assert.deepEqual(row, { title: platformApp.title, redirect_urls: platformApp.redirectUrls }, "nothing changed");
      assert.equal((await t.pool.query("select count(*)::int as n from base.cm__platform_apps")).rows[0].n, 1);
    } finally {
      await restricted.pool.end();
      await t.pool.query(`drop owned by ${role}; drop role ${role}`);
    }
  });

  test("one platform client and IP have separate token quotas for each installation", async t => {
    t.after(setLogSink(() => {}));
    const request = (shop: Shop, secret = clientSecret) => app.request("/admin/oauth/access_token", {
      method: "POST", headers: { "x-real-ip": "192.0.2.10" },
      body: new URLSearchParams({ shop: shop.myshopifyDomain, client_id: platformApp.clientId, client_secret: secret, grant_type: "unsupported" }),
    });
    for (let i = 0; i < 60; i++) assert.equal((await request(shopA, "wrong")).status, 400);
    const denied = await request(shopB, "wrong");
    assert.equal(denied.status, 429);
    assert.ok(Number(denied.headers.get("Retry-After")) > 0);

    for (let i = 0; i < 600; i++) assert.equal((await request(shopA)).status, 400);
    const refused = await request(shopA);
    assert.equal(refused.status, 429);
    assert.ok(Number(refused.headers.get("Retry-After")) > 0);
    const other = await request(shopB);
    assert.equal((await other.json() as Json).error, "unsupported_grant_type");
  });

  test("OAuth for a platform app: an authorization code, a refresh token and a session token exchange each answer only for the shop the request names", async () => {
    const secretOf = { client_id: platformApp.clientId, client_secret: clientSecret };
    const rowOf = async (shop: Shop) => (await t.pool.query("select id from base.cm__apps where org_id = $1 and platform_app_id = $2", [shop.orgId, platformApp.id])).rows[0].id as string;
    const ownerKey = async (shop: Shop) => (await t.pool.query("select id from base.cm__gov_keys where org_id = $1 and role = 'owner' limit 1", [shop.orgId])).rows[0].id as string;
    const appRowA = { id: await rowOf(shopA), orgId: shopA.orgId } as AppRow;
    const code = await issueAuthCode(t.db, shopA.orgId, appRowA, { scopes: ["read_products"], redirectUri: platformApp.redirectUrls[0], perUser: false, userKeyId: await ownerKey(shopA) });
    // Shop B's installation never spends shop A's code.
    assert.equal((await tokenRequest({ ...secretOf, grant_type: "authorization_code", code, shop: shopB.myshopifyDomain })).status, 400);
    const issued = await tokenRequest({ ...secretOf, grant_type: "authorization_code", code, shop: shopA.myshopifyDomain, expiring: "1" });
    assert.equal(issued.status, 200, JSON.stringify(issued.json));
    assert.ok(issued.json.refresh_token, "an expiring grant carries a refresh token");
    assert.equal((await resolveAppToken(t.db, issued.json.access_token))?.orgId, shopA.orgId);
    assert.equal((await tokenRequest({ ...secretOf, grant_type: "authorization_code", code, shop: shopA.myshopifyDomain })).status, 400, "a code is spent once");

    await t.pool.query("update base.cm__app_tokens set expires_at = now() where org_id = $1 and refresh_token_sha256 is not null", [shopA.orgId]);
    assert.equal((await tokenRequest({ ...secretOf, grant_type: "refresh_token", refresh_token: issued.json.refresh_token, shop: shopB.myshopifyDomain })).status, 400, "shop A's refresh token is nothing in shop B");
    const refreshed = await tokenRequest({ ...secretOf, grant_type: "refresh_token", refresh_token: issued.json.refresh_token, shop: shopA.myshopifyDomain });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
    assert.notEqual(refreshed.json.refresh_token, issued.json.refresh_token);
    const refreshedGrant = await resolveAppToken(t.db, refreshed.json.access_token);
    assert.equal(refreshedGrant?.orgId, shopA.orgId);
    assert.equal(refreshedGrant?.clientId, platformApp.clientId);

    const jwt = (claims: Json, secret = clientSecret) => {
      const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const head = `${enc({ alg: "HS256", typ: "JWT" })}.${enc(claims)}`;
      return `${head}.${createHmac("sha256", secret).update(head).digest("base64url")}`;
    };
    const now = Math.floor(Date.now() / 1000);
    const claims = (shop: Shop) => ({ iss: `https://${shop.myshopifyDomain}/admin`, dest: `https://${shop.myshopifyDomain}`, aud: platformApp.clientId, sub: "1", exp: now + 60, nbf: now - 5, iat: now, jti: randomUUID(), sid: "s" });
    const exchange = (subject: string, shop: Shop) => tokenRequest({
      ...secretOf, grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: subject, shop: shop.myshopifyDomain,
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token", requested_token_type: "urn:shopify:params:oauth:token-type:offline-access-token",
    });
    const exchanged = await exchange(jwt(claims(shopB)), shopB);
    assert.equal(exchanged.status, 200, JSON.stringify(exchanged.json));
    assert.equal((await resolveAppToken(t.db, exchanged.json.access_token))?.orgId, shopB.orgId);
    tokens[shopB.orgId] = exchanged.json.access_token; // an offline grant replaces the shop's earlier offline token
    assert.equal((await exchange(jwt(claims(shopA)), shopB)).status, 400, "a session token for shop A is refused in shop B");
    assert.equal((await exchange(jwt(claims(shopB), clientSecretOf(WEBHOOK_KEY, shopB.orgId, platformApp.id, 1)), shopB)).status, 400, "signed with a shop key's derivation");

    // Admin GraphQL names the app by the platform's client id, never the shop row's internal one.
    const gql = await app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "x-shopify-access-token": refreshed.json.access_token, "content-type": "application/json" },
      body: JSON.stringify({ query: "{ currentAppInstallation { app { apiKey title } } }" }),
    });
    assert.equal(gql.status, 200);
    const installation = ((await gql.json()) as Json).data.currentAppInstallation;
    assert.equal(installation.app.apiKey, platformApp.clientId);
  });

  test("webhooks: each shop's deliveries are signed with the one platform secret, never a shop's own key; uninstall ends one shop's install only", async () => {
    // The shop's own signing key differs from the server's: a platform app's deliveries still sign with the platform's.
    const calls: { headers: Record<string, string>; raw: string; url: string }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ url, raw: String(init.body), headers: init.headers as Record<string, string> });
      return new Response("", { status: 200 });
    }) as unknown as typeof fetch;
    const UNINSTALLED = "https://first-party.example.com/uninstalled";
    for (const shop of [shopA, shopB]) {
      const subscribe = await app.request("/admin/api/2026-10/graphql.json", {
        method: "POST", headers: { "x-shopify-access-token": tokens[shop.orgId]!, "content-type": "application/json" },
        body: JSON.stringify({ query: `mutation { webhookSubscriptionCreate(topic: APP_UNINSTALLED, webhookSubscription: { uri: "${UNINSTALLED}", format: JSON }) { webhookSubscription { id } userErrors { message code } } }` }),
      });
      const made = (await subscribe.json()) as Json;
      assert.deepEqual(made.data?.webhookSubscriptionCreate?.userErrors, [], JSON.stringify(made));
    }
    for (const shop of [shopA, shopB]) {
      const done = await platform("POST", `/shops/${shop.orgId}/apps/first-party/uninstall`, {});
      assert.equal(done.status, 200, JSON.stringify(done.json));
      assert.equal(done.json.orgId, shop.orgId);
      assert.equal(await resolveAppToken(t.db, tokens[shop.orgId]!), null, "the uninstall revoked that shop's token");
      if (shop === shopA) {
        const b = await resolveAppToken(t.db, tokens[shopB.orgId]!);
        assert.equal(b?.orgId, shopB.orgId, "shop B's install is untouched by shop A's uninstall");
      }
      await settleWebhookDeliveries();
      calls.length = 0;
      // Shop A's server holds a shop signing key of its own; shop B's holds only the deployment key (P1: platformKey alone must still deliver).
      const config: EventsConfig = shop === shopA
        ? { key: `a-shop-own-key-${shop.orgId}`, platformKey: WEBHOOK_KEY, allowInsecure: false, inline: false, onlyOrgId: shop.orgId }
        : { key: undefined, platformKey: WEBHOOK_KEY, allowInsecure: false, inline: false, onlyOrgId: shop.orgId };
      const sent = await deliverWebhooks(t.db, config, { fetch: fetcher, now: new Date(Date.now() + SHOP_REDACT_DELAY_MS + 3_600_000) });
      assert.equal(sent.failed, 0, JSON.stringify(sent));
      for (const [topic, url] of [["app/uninstalled", UNINSTALLED], ["shop/redact", COMPLIANCE["shop/redact"]]] as const) {
        const call = calls.find((c) => c.url === url && c.headers["x-shopify-topic"] === topic);
        assert.ok(call, `${topic} reaches the app: ${JSON.stringify(calls.map((c) => [c.url, c.headers["x-shopify-topic"]]))}`);
        assert.equal(call.headers["x-shopify-hmac-sha256"], createHmac("sha256", clientSecret).update(call.raw, "utf8").digest("base64"), `${topic} is signed with the platform app's secret`);
        assert.equal(call.headers["x-shopify-shop-domain"], shop.myshopifyDomain, "and names the shop by its permanent domain");
      }
    }
    // Without the deployment key nothing of a platform app's is claimed, and with neither key nothing is attempted.
    assert.deepEqual(await deliverWebhooks(t.db, { allowInsecure: false, inline: false }, { fetch: fetcher }), { fannedOut: 0, claimed: 0, delivered: 0, failed: 0, gone: 0, removed: 0, filtered: 0 });
    assert.equal((await platform("POST", `/shops/${shopA.orgId}/apps/first-party/uninstall`, {})).status, 409, "already uninstalled");
  });

  test("rotate: the old secret stops in every shop at once; disable: no new install, existing installs keep working", async () => {
    for (const shop of [shopA, shopB]) {
      const installed = await platform("POST", `/shops/${shop.orgId}/apps/first-party/install`, {});
      assert.equal(installed.status, 200);
      tokens[shop.orgId] = installed.json.accessToken ?? tokens[shop.orgId];
    }
    const one = (await platform("GET", "/apps/first-party")).json.app;
    const rotated = await platform("POST", "/apps/first-party/rotate-secret", { expectedVersion: one.version });
    assert.equal(rotated.status, 200, JSON.stringify(rotated.json));
    const next = rotated.json.clientSecret;
    assert.equal(next, platformClientSecretOf(WEBHOOK_KEY, platformApp.id, 2));
    const base = { client_id: platformApp.clientId, grant_type: "client_credentials" };
    for (const shop of [shopA, shopB]) {
      assert.equal((await tokenRequest({ ...base, client_secret: clientSecret, shop: shop.myshopifyDomain })).status, 400, "the old secret");
      assert.equal((await tokenRequest({ ...base, client_secret: next, shop: shop.myshopifyDomain })).status, 200, "the new secret");
    }
    const disabled = await platform("POST", "/apps/first-party/disable", {});
    assert.equal(disabled.status, 200);
    assert.ok(disabled.json.app.disabledAt);
    const refused = await platform("POST", `/shops/${shopC.orgId}/apps/first-party/install`, {});
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.match(JSON.stringify(refused.json), /DISABLED/);
    assert.equal((await tokenRequest({ ...base, client_secret: next, shop: shopB.myshopifyDomain })).status, 200, "an existing install keeps working");
    // The app uninstalls itself over Admin GraphQL: the answer names it by the platform's client id.
    const gql = await app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "x-shopify-access-token": tokens[shopA.orgId]!, "content-type": "application/json" },
      body: JSON.stringify({ query: "mutation { appUninstall { app { apiKey } userErrors { message } } }" }),
    });
    assert.equal(gql.status, 200);
    const uninstalled = ((await gql.json()) as Json).data.appUninstall;
    assert.deepEqual(uninstalled, { app: { apiKey: platformApp.clientId }, userErrors: [] }, JSON.stringify(uninstalled));
  });

  test("existing Function links follow the installed grant when the catalogue changes", async () => {
    const handle = "rule-editor";
    const appUrl = "https://rules.example/app";
    const made = await platform("POST", "/apps", { handle, title: "Rule editor", appUrl, scopes: ["write_validations"] });
    assert.equal(made.status, 201);
    const install = await platform("POST", `/shops/${shopC.orgId}/apps/${handle}/install`, {});
    assert.equal(install.status, 200);
    const { appId } = install.json;
    const deploy = await owner(shopC, "POST", "/functions", {
      appId, handle: "minimum", title: "Minimum spend", target: "cart.validations.generate.run",
      inputQuery: "query { cart { lines { id } } }",
      wasmBase64: Buffer.from(staticOutputWasm('{"operations":[]}')).toString("base64"),
      ui: { paths: { create: "/new", details: "/edit/:id" } },
    });
    assert.equal(deploy.status, 201);
    const result = await app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": install.json.accessToken },
      body: JSON.stringify({ query: 'mutation { validationCreate(validation:{functionHandle:"minimum"}){ validation{id} userErrors{message} } }' }),
    });
    const created = ((await result.json()) as Json).data.validationCreate;
    assert.deepEqual(created.userErrors, []);
    const read = async () => (await owner(shopC, "GET", "/apps/" + appId)).json.app.functionSettings;
    const original = await read();
    assert.equal(original[0].owners[0].detailsUrl, appUrl + "/edit/" + created.validation.id.split("/").at(-1));
    const change = async (input: Json) => {
      const path = "/apps/" + handle;
      const expectedVersion = (await platform("GET", path)).json.app.version;
      assert.equal((await platform("PATCH", path, { expectedVersion, ...input })).status, 200);
    };
    await change({ appUrl: "https://replacement.example/" });
    assert.deepEqual(await read(), [], "a changed destination needs a synchronized installation");
    await change({ appUrl, scopes: ["read_products"] });
    const pendingConsent = await read();
    assert.equal((await platform("POST", "/apps/" + handle + "/disable")).status, 200);
    const disabled = await read();
    assert.deepEqual({ pendingConsent, disabled }, { pendingConsent: original, disabled: original });
  });

  test("shop installs and OAuth consent honor the current platform registration after uninstall", async () => {
    const redirect = "https://partner.example.com/callback";
    const created = await platform("POST", "/apps", { handle: "partner", title: "Partner", scopes: ["read_products", "read_orders"], redirectUrls: [redirect] });
    assert.equal(created.status, 201);
    const path = `/shops/${shopC.orgId}/apps/partner`;
    const installed = await platform("POST", path + "/install");
    assert.equal(installed.status, 200);
    const local = `/apps/${installed.json.appId}`;
    assert.equal((await platform("PATCH", "/apps/partner", {
      expectedVersion: created.json.app.version, scopes: ["read_products"], complianceUrls: COMPLIANCE,
    })).status, 200);
    const extra = await owner(shopC, "POST", local + "/install", { scopes: ["read_orders"] });
    const allowed = await owner(shopC, "POST", local + "/install", {});
    assert.equal(allowed.status, 200);
    const subscriptions = await t.pool.query("select callback_url from base.cm__webhook_subscriptions where installation_id = $1", [allowed.json.app.installation.id]);
    assert.equal((await platform("POST", path + "/uninstall")).status, 200);
    assert.equal((await platform("POST", "/apps/partner/disable")).status, 200);
    const form = new URLSearchParams({ client_id: created.json.app.clientId, shop: shopC.myshopifyDomain, redirect_uri: redirect, decision: "install" });
    const get = await app.request("/admin/oauth/authorize?" + form);
    const post = await app.request("/admin/oauth/authorize", { method: "POST", headers: { "sec-fetch-site": "same-origin" }, body: form });
    const disabled = await owner(shopC, "POST", local + "/install", {});
    assert.deepEqual({ extra: extra.status, disabled: disabled.status, get: get.status, post: post.status,
      granted: allowed.json.app.installation.grantedScopes, compliance: subscriptions.rows.map(r => r.callback_url).sort() }, {
      extra: 400, disabled: 409, get: 403, post: 403, granted: ["read_products"], compliance: Object.values(COMPLIANCE).sort(),
    });
  });
});
