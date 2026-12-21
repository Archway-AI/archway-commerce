// The app model: scopes, apps made in the admin, installing, the secrets shown once, rotating, and uninstalling.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { ADMIN_TOKEN, mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { createKey } from "../governance/keys.ts";
import { settleWebhookDeliveries } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { expand, InvalidScope, isScopeHandle, parseScopes, satisfies, SCOPES, topicNeeds, userCeiling } from "./scopes.ts";
import { clientSecretOf, hashToken, looksLikeAppToken, newToken, signQuery } from "./secrets.ts";
import { resolveAppToken } from "./store.ts";

type Json = any;
const KEY = "test-webhook-key-not-a-secret";
const config: EventsConfig = { key: KEY, allowInsecure: false, shopDomain: "mock.example", inline: false };

describe("scopes", () => {
  test("a list is parsed, deduplicated, and an unknown or removed handle is refused", () => {
    assert.deepEqual(parseScopes("read_products, write_products,read_products"), ["read_products", "write_products"]);
    assert.deepEqual(parseScopes(["read_orders"]), ["read_orders"]);
    assert.deepEqual(parseScopes(""), []);
    assert.throws(() => parseScopes("read_products,read_nothing"), InvalidScope);
    assert.throws(() => parseScopes("read_price_rules"), /removed|not/i);
  });

  test("a write scope grants its read, and aliases follow", () => {
    const set = expand(["write_products", "read_orders"]);
    assert.ok(set.has("read_products") && set.has("write_products") && set.has("read_orders"));
    assert.ok(!set.has("write_orders"));
    assert.ok(satisfies(set, ["read_products"]));
    assert.ok(satisfies(set, ["write_orders", "read_orders"]), "any one of the list is enough");
    assert.ok(!satisfies(set, ["write_customers"]));
    assert.ok(satisfies(set, []), "an empty need is open");
  });

  test("every handle is unique, and each one names a support state", () => {
    const handles = SCOPES.map((s) => s.handle);
    assert.equal(new Set(handles).size, handles.length);
    for (const s of SCOPES) assert.ok(["api", "webhooks", "recorded"].includes(s.support), s.handle);
    assert.ok(isScopeHandle("read_products") && !isScopeHandle("nope"));
  });

  test("a staff member's ceiling drops the scopes only an owner may use", () => {
    const granted = expand(["write_products", "write_discounts", "read_orders"]);
    const staff = userCeiling("staff", granted);
    assert.ok(staff.has("write_products") && staff.has("read_orders"));
    assert.ok(!staff.has("write_discounts"));
    assert.ok(userCeiling("owner", granted).has("write_discounts"));
  });

  test("webhook topics need scopes, are open, or are closed to apps", () => {
    assert.deepEqual(topicNeeds("app/uninstalled"), []);
    assert.ok(topicNeeds("products/create")!.includes("read_products"));
    assert.ok(topicNeeds("orders/create")!.includes("read_orders"));
  });
});

describe("secrets", () => {
  test("tokens have Shopify's prefixes and are stored only as a hash", () => {
    const off = newToken("offline");
    const on = newToken("online");
    assert.match(off, /^cmat_[0-9a-f]{32}$/);
    assert.match(on, /^cmua_[0-9a-f]{32}$/);
    assert.ok(looksLikeAppToken(off) && looksLikeAppToken(on) && !looksLikeAppToken("cmk_abc"));
    assert.match(hashToken(off), /^[0-9a-f]{64}$/);
  });

  test("the client secret depends on the version, and the query signature ignores hmac and the order of parameters", () => {
    const a = clientSecretOf(KEY, "org", "app", 1);
    assert.match(a, /^cmss_[0-9a-f]{32}$/);
    assert.equal(a, clientSecretOf(KEY, "org", "app", 1));
    assert.notEqual(a, clientSecretOf(KEY, "org", "app", 2));
    assert.notEqual(a, clientSecretOf("another-key", "org", "app", 1));
    const sig = signQuery(a, { shop: "x.myshopify.com", code: "c", timestamp: "1" });
    assert.equal(sig, signQuery(a, { timestamp: "1", code: "c", hmac: "ignored", shop: "x.myshopify.com" }));
    assert.notEqual(sig, signQuery(a, { shop: "x.myshopify.com", code: "d", timestamp: "1" }));
  });
});

describe("apps in the admin", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("apps", { events: config }); });
  after(async () => { await settleWebhookDeliveries(); await s.dropAll(); });

  test("a custom app is made, shows its client secret once, and installs with one access token shown once", async () => {
    const made = await s.ok("POST", "/apps", { title: "Stock sync", kind: "custom", scopes: ["read_products", "write_inventory"] }, 201);
    assert.match(made.app.clientId, /^[0-9a-f]{32}$/);
    assert.match(made.clientSecret, /^cmss_[0-9a-f]{32}$/);
    assert.equal(made.app.installation, null);
    assert.match(made.app.appId, /^gid:\/\/shopify\/App\/\d+$/);

    const installed = await s.ok("POST", `/apps/${made.app.id}/install`, {});
    assert.match(installed.accessToken, /^cmat_[0-9a-f]{32}$/);
    assert.deepEqual(installed.app.installation.grantedScopes, ["read_products", "write_inventory"]);

    const grant = await resolveAppToken(s.db, installed.accessToken);
    assert.ok(grant && grant.orgId === s.orgId && grant.title === "Stock sync");
    assert.ok(grant.scopes.has("read_inventory"), "a write scope grants its read");

    // Neither secret is listed, stored in the ledger, or sent in an event.
    const list = JSON.stringify((await s.ok("GET", "/apps")).apps);
    assert.ok(!list.includes(installed.accessToken) && !list.includes(made.clientSecret));
    const { rows } = await s.t_pool_rows_raw("select params, outcome, requester from base.cm__gov_requests where action like 'cm.app.%'");
    const stored = JSON.stringify(rows);
    assert.ok(!stored.includes(installed.accessToken) && !stored.includes(made.clientSecret) && !stored.includes("cmss_") && !stored.includes("cmat_"));
    const events = JSON.stringify(await s.t_pool_rows("select payload from base.cm__outbox where topic like 'app/%'"));
    assert.ok(!events.includes("cmss_") && !events.includes("cmat_"));
    assert.deepEqual((await s.topics()).filter((t) => t.startsWith("app/")), ["app/create", "app/install"]);

    // The secret can be read again by an owner, because it is derived.
    const again = await s.ok("GET", `/apps/${made.app.id}/secret`);
    assert.equal(again.clientSecret, made.clientSecret);
  });

  test("rotating the secret changes it, and the old one is gone", async () => {
    const made = await s.ok("POST", "/apps", { title: "Rotating", kind: "oauth", redirectUrls: ["https://app.example.com/cb"], scopes: ["read_orders"] }, 201);
    const rotated = await s.ok("POST", `/apps/${made.app.id}/rotate-secret`, { expectedVersion: made.app.version });
    assert.notEqual(rotated.clientSecret, made.clientSecret);
    assert.equal((await s.ok("GET", `/apps/${made.app.id}/secret`)).clientSecret, rotated.clientSecret);
    const stale = await s.admin("POST", `/apps/${made.app.id}/rotate-secret`, { expectedVersion: made.app.version });
    assert.equal(stale.status, 409);
  });

  test("bad input is refused with userErrors: an unknown scope, a plain http redirect, no title", async () => {
    const scope = await s.admin("POST", "/apps", { title: "X", kind: "custom", scopes: ["read_nothing"] });
    assert.equal(scope.status, 400);
    assert.equal(scope.json.userErrors[0].code, "invalid_scope");
    assert.equal((await s.admin("POST", "/apps", { title: "X", kind: "oauth", redirectUrls: ["http://evil.example.com/cb"] })).status, 400);
    assert.equal((await s.admin("POST", "/apps", { kind: "custom" })).status, 400);
  });

  test("only an owner makes an app", async () => {
    const staff = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Staff" });
    const res = await s.admin("POST", "/apps", { title: "Nope", kind: "custom" }, staff.key);
    assert.equal(res.status, 403);
    assert.equal((await s.admin("GET", "/apps", undefined, staff.key)).status, 200, "staff may read the list");
    assert.equal((await s.admin("GET", "/apps/anything/secret", undefined, staff.key)).status, 403);
  });

  test("uninstalling ends the tokens and the app's subscriptions, and tells the app and only the app", async () => {
    const made = await s.ok("POST", "/apps", { title: "Leaver", kind: "custom", scopes: ["read_products"] }, 201);
    const installed = await s.ok("POST", `/apps/${made.app.id}/install`, {});
    const installationId = installed.app.installation.id;
    // The app subscribes with its own installation (the executor the GraphQL mutation calls).
    for (const topic of ["PRODUCTS_CREATE", "APP_UNINSTALLED"]) {
      await s.t_pool_rows_raw(
        "insert into base.cm__webhook_subscriptions (org_id, id, legacy_id, topic, callback_url, installation_id) values ($1, gen_random_uuid(), (select coalesce(max(legacy_id), 0) + 1 from base.cm__webhook_subscriptions where org_id = $1), $2, $3, $4)",
        [s.orgId, topic === "PRODUCTS_CREATE" ? "products/create" : "app/uninstalled", `https://app.example.com/${topic}`, installationId]);
    }
    const done = await s.ok("POST", `/apps/${made.app.id}/uninstall`, {});
    assert.equal(done.app.installation, null);
    assert.equal(done.subscriptionsEnded, 1);
    assert.equal(await resolveAppToken(s.db, installed.accessToken), null, "the token no longer works");
    const left = await s.t_pool_rows("select topic, retire_after_delivery from base.cm__webhook_subscriptions where installation_id = $1", [installationId]);
    assert.deepEqual(left, [{ topic: "app/uninstalled", retire_after_delivery: true }]);
    const out = await s.t_pool_rows("select topic, audience_installation_id from base.cm__outbox where topic = 'app/uninstalled'");
    assert.deepEqual(out, [{ topic: "app/uninstalled", audience_installation_id: installationId }]);
    assert.equal((await s.admin("POST", `/apps/${made.app.id}/uninstall`, {})).status, 409, "a second uninstall is refused");
  });

  test("installing again with more scopes is a scope change: the app is told,", async () => {
    const made = await s.ok("POST", "/apps", { title: "Grower", kind: "custom", scopes: ["read_products"] }, 201);
    await s.ok("POST", `/apps/${made.app.id}/install`, {});
    const widened = await s.ok("POST", `/apps/${made.app.id}/install`, { scopes: ["read_products", "read_orders"] });
    assert.deepEqual(widened.app.installation.grantedScopes, ["read_products", "read_orders"]);
    assert.equal(widened.accessToken, undefined);
    const rows = await s.t_pool_rows("select topic, audience_installation_id from base.cm__outbox where topic = 'app/scopes_update'");
    assert.equal(rows.length, 1);
    assert.ok(rows[0].audience_installation_id);
  });
});

describe("a retried app write", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("appsreplay", { events: config }); });
  after(async () => { await settleWebhookDeliveries(); await s.dropAll(); });

  test("a retried write with the same idempotency key answers the same and changes nothing twice (create, update, install, rotate, uninstall)", async () => {
    const send = async (method: string, path: string, body: unknown, key: string) => {
      const res = await s.app.request(`/admin/v1/orgs/${s.orgId}${path}`, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as Json };
    };
    const apps = async () => (await s.ok("GET", "/apps")).apps.length as number;
    const before = await apps();
    const key = (n: string) => `replay-${n}-${Math.random().toString(36).slice(2)}`;
    const create = { title: "Replayed", kind: "custom", scopes: ["read_products"] };
    const k1 = key("create");
    const first = await send("POST", "/apps", create, k1);
    const again = await send("POST", "/apps", create, k1);
    assert.deepEqual([first.status, again.status], [201, 201]);
    assert.equal(again.json.app.id, first.json.app.id, "the same app");
    assert.equal(await apps(), before + 1, "one app, not two");
    const id = first.json.app.id;
    const k2 = key("update");
    const upd = await send("PATCH", `/apps/${id}`, { expectedVersion: first.json.app.version, title: "Replayed again" }, k2);
    assert.equal(upd.status, 200, JSON.stringify(upd.json));
    assert.equal((await send("PATCH", `/apps/${id}`, { expectedVersion: first.json.app.version, title: "Replayed again" }, k2)).status, 200);
    const k3 = key("install");
    const inst = await send("POST", `/apps/${id}/install`, {}, k3);
    assert.equal(inst.status, 200, JSON.stringify(inst.json));
    assert.equal((await send("POST", `/apps/${id}/install`, {}, k3)).status, 200);
    const tokens = await s.t_pool_rows("select 1 from base.cm__app_tokens where org_id = $1", [s.orgId]);
    const afterInstall = tokens.length;
    const cur = (await s.ok("GET", `/apps/${id}`)).app;
    const k4 = key("rotate");
    const rot = await send("POST", `/apps/${id}/rotate-secret`, { expectedVersion: cur.version }, k4);
    assert.equal(rot.status, 200, JSON.stringify(rot.json));
    assert.equal((await send("POST", `/apps/${id}/rotate-secret`, { expectedVersion: cur.version }, k4)).status, 200);
    assert.equal((await s.ok("GET", `/apps/${id}`)).app.version, cur.version + 1, "rotated once, not twice");
    assert.equal((await s.t_pool_rows("select 1 from base.cm__app_tokens where org_id = $1", [s.orgId])).length, afterInstall, "a replay mints no token");
    const k5 = key("uninstall");
    const gone = await send("POST", `/apps/${id}/uninstall`, {}, k5);
    assert.equal(gone.status, 200, JSON.stringify(gone.json));
    assert.equal((await send("POST", `/apps/${id}/uninstall`, {}, k5)).status, 200);
    assert.equal((await s.topics()).filter((t) => t === "app/uninstalled").length >= 1, true);
  });
});
