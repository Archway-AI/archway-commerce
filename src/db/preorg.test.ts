// The reads that run before a request knows its shop (src/db/preorg.ts, db/0749_rls_lookups.sql) work under a NOSUPERUSER NOBYPASSRLS role: every credential
// and verified host still names its shop, a host and a token of different shops are still refused, and a shop's public URLs are not lost.
// Setup and assertions run on the admin role; the code under test runs on the restricted one.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { createApp, findAppByClientId, installApp, issueToken, resolveAppToken } from "../apps/store.ts";
import { findOrgByStorefrontToken } from "../catalog/port.ts";
import { newCart, seedShop } from "../checkout/test-support.ts";
import { registerClient } from "../customer/clients.ts";
import { findClient, issueTokens, principalOf } from "../customer/store.ts";
import { accessForAnyOrgKey, accessForKey, createKey, personById, personForSignIn } from "../governance/keys.ts";
import { requestShop } from "../shop/resolve.ts";
import { runActivation } from "./app-role-grant.ts";
import { withTx } from "./client.ts";
import { withOrg } from "./org-scope.ts";
import { preorgPayPalMerchant } from "./preorg.ts";
import { all, credentialedShop, LOOKUP_CALLS, LOOKUPS, lookups, none } from "./preorg-test-support.ts";
import { restrictedTestDatabase } from "./rls-test-support.ts";
import { checkouts, customers } from "./schema.ts";

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

test("hosts, storefront tokens, checkout links and thank-you pages name their shop under the restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "preorg_shop");
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const token = randomBytes(32).toString("hex");
  await admin.pool.query("insert into base.cm__domains(org_id, host, verified) values ($1, 'a.shop.test', true), ($2, 'b.shop.test', false), ($2, 'b2.shop.test', true)", [a.orgId, b.orgId]);
  await admin.pool.query("update base.cm__shops set private_storefront_token_sha256 = $2 where org_id = $1", [b.orgId, sha256(token)]);
  await admin.pool.query("insert into base.cm__shop_settings(org_id, settings) values ($1, $2)", [b.orgId, { "urls.publicUrl": "https://api.b.test", "urls.storefrontOrigin": "https://b.test" }]);
  const select = (host: string, path: string, init?: RequestInit) => requestShop(app.db, new Request(`https://${host}${path}`, init));

  assert.deepEqual(await select("a.shop.test", "/cart/1:1"), { kind: "shop", orgId: a.orgId });
  assert.deepEqual(await select("b.shop.test", "/cart/1:1"), { kind: "refused", status: 404 }, "an unverified host names nothing");
  const graphql = "/api/2026-10/graphql.json";
  const headers = { "Shopify-Storefront-Private-Token": token };
  const found = await select("engine.test", graphql, { headers });
  assert.equal(found.kind === "shop" && found.orgId, b.orgId);
  assert.deepEqual(found.kind === "shop" && found.publicSettings?.urls, { publicUrl: "https://api.b.test", storefrontOrigin: "https://b.test" }, "the shop's URLs survive");
  assert.deepEqual(await select("a.shop.test", graphql, { headers }), { kind: "refused", status: 404 }, "another shop's host refuses the token");

  const cart = await newCart(a, [{ variant: a.A, quantity: 1 }]);
  assert.deepEqual(await select("engine.test", `/checkout/${cart.token}?key=${cart.key}`), { kind: "shop", orgId: a.orgId });
  assert.deepEqual(await select("b2.shop.test", `/checkout/${cart.token}?key=${cart.key}`), { kind: "refused", status: 404 }, "another shop's host cannot open the link");
  assert.deepEqual(await select("engine.test", `/checkout/${cart.token}?key=wrong`), { kind: "refused", status: 404 });
  await admin.db.insert(checkouts).values({ orgId: a.orgId, id: randomUUIDv7(), cartId: cart.id, cartVersion: 1, currency: "CAD", subtotalMinor: 2000n, lines: [],
    expiresAt: new Date(Date.now() + 3600_000), stripeSessionId: "cs_test_preorg" });
  assert.deepEqual(await select("engine.test", "/orders/thanks?session_id=cs_test_preorg"), { kind: "shop", orgId: a.orgId });
  assert.deepEqual(await select("engine.test", "/orders/thanks?session_id=cs_test_other"), { kind: "refused", status: 404 });
});

test("PayPal resolves one matching merchant in the requested mode under the restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "preorg_paypal");
  const { orgId } = await seedShop(admin.db);
  const merchantRef = "SELLER123";
  const lookup = (live = false) => preorgPayPalMerchant(app.db, merchantRef, live);
  async function account(org: string) {
    const id = randomUUIDv7();
    await admin.pool.query(`insert into base.cm__payment_accounts
      (org_id, id, payment_provider, merchant_ref, live, auth_mode)
      values ($1, $2, 'paypal', $3, false, 'oauth_partner')`, [org, id, merchantRef]);
    return id;
  }
  async function merchant(org: string, accountId: string, externalRef: string) {
    const id = randomUUIDv7();
    await admin.pool.query(`insert into base.cm__payment_merchant_accounts
      (org_id, id, payment_provider, provider_account_id, external_ref)
      values ($1, $2, 'paypal', $3, $4)`, [org, id, accountId, externalRef]);
    return id;
  }

  const accountId = await account(orgId);
  await merchant(orgId, accountId, "OTHER");
  assert.equal(await lookup(), undefined);
  const merchantAccountId = await merchant(orgId, accountId, merchantRef);
  assert.equal(await lookup(true), undefined);
  assert.equal(await preorgPayPalMerchant(app.db, "OTHER", false), undefined);
  assert.deepEqual(await lookup(), { orgId, accountId, merchantAccountId, authMode: "oauth_partner", retiredAt: null });

  // Simulate a lost uniqueness guarantee in this disposable database.
  const other = await seedShop(admin.db);
  await admin.pool.query("alter table base.cm__payment_accounts drop constraint cm__payment_accounts_payment_provider_live_merchant_ref_key");
  await merchant(other.orgId, await account(other.orgId), merchantRef);
  await assert.rejects(lookup(), /Ambiguous PayPal merchant/);
});

test("staff keys, app client ids and app tokens name their shop under the restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "preorg_keys");
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const owner = await createKey(admin.db, { orgId: a.orgId, kind: "person", role: "owner", display: "Owner A" });
  await createKey(admin.db, { orgId: b.orgId, kind: "person", role: "owner", display: "Owner B" });

  assert.equal((await personForSignIn(app.db, owner.key))?.orgId, a.orgId);
  assert.equal((await accessForAnyOrgKey(app.db, owner.key))?.actor.orgId, a.orgId);
  assert.equal((await accessForKey(app.db, a.orgId, owner.key))?.actor.id, owner.id);
  assert.equal(await accessForKey(app.db, b.orgId, owner.key), null, "a key counts only in its own org");
  assert.equal((await personById(app.db, a.orgId, owner.id))?.id, owner.id);

  const { made, token } = await withTx(admin.db, async (tx) => {
    const made = await createApp(tx, a.orgId, { kind: "custom", title: "Preorg app", scopes: ["read_products"] }, "test");
    const installed = await installApp(tx, a.orgId, made.id, [], { display: "Owner A", keyId: owner.id }, { merge: false });
    return { made, token: installed.token?.token ?? (await issueToken(tx, a.orgId, installed.installation.id, "offline")).token };
  });
  assert.equal((await findAppByClientId(app.db, made.clientId))?.id, made.id);
  const grant = await resolveAppToken(app.db, token);
  assert.equal(grant?.orgId, a.orgId);
  assert.equal(grant?.appId, made.id);
});

test("Customer Account clients and access tokens name their shop under the restricted role", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "preorg_customer");
  const a = await seedShop(admin.db);
  const client = await registerClient(admin.db, a.orgId, { redirectUris: ["https://a.test/callback"], public: true });
  assert.equal((await findClient(app.db, client.clientId))?.orgId, a.orgId);

  const customerId = randomUUIDv7();
  await admin.db.insert(customers).values({ orgId: a.orgId, id: customerId, legacyId: 7001n, email: "shopper@example.com" });
  const issued = await withTx(admin.db, (tx) => issueTokens(tx, a.orgId, customerId, client.clientId, new Date(), "openid email customer-account-api:full"));
  const principal = await principalOf(app.db, issued.accessToken, new Date());
  assert.equal(principal?.orgId, a.orgId);
  assert.equal(principal?.customerId, customerId);
  assert.equal(principal?.email, "shopper@example.com");
});

test("only the app role may run the SECURITY DEFINER functions: PUBLIC may not", async (t) => {
  const { admin, role } = await restrictedTestDatabase(t, "preorg_execute");
  await runActivation(admin.url, "revoke_public_lookups.sql");
  const stranger = `commerce_test_stranger_${randomBytes(6).toString("hex")}`;
  await admin.pool.query(`create role ${stranger} nologin nosuperuser nobypassrls; grant usage on schema base to ${stranger}`);
  try {
    const { rows } = await admin.pool.query<{ fn: string; anyone: boolean; stranger: boolean; app: boolean }>(`
      select p.oid::regprocedure::text as fn, has_function_privilege('public', p.oid, 'EXECUTE') as anyone,
        has_function_privilege($1, p.oid, 'EXECUTE') as stranger, has_function_privilege($2, p.oid, 'EXECUTE') as app
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'base' and p.prosecdef order by 1`, [stranger, role]);
    assert.equal(rows.length, LOOKUP_CALLS.length);
    assert.deepEqual(rows.filter((r) => r.anyone || r.stranger || !r.app), [], "PUBLIC and a role with no grant are refused, the app role is not");
  } finally {
    await admin.pool.query(`drop owned by ${stranger}; drop role ${stranger}`);
  }
});

test("a session bound to one shop gets nothing of another shop's from the eleven credential lookups", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "preorg_bound");
  const a = await credentialedShop(admin, "a");
  const b = await credentialedShop(admin, "b");

  assert.deepEqual(await lookups(app, a), all(a.orgId), "unbound: A's credentials name A");
  assert.deepEqual(await lookups(app, b), all(b.orgId), "unbound: B's credentials name B");
  assert.deepEqual(await withOrg(a.orgId, () => lookups(app, a)), all(a.orgId), "bound to A: A's credentials still name A");
  assert.deepEqual(await withOrg(a.orgId, () => lookups(app, b)), none(), "bound to A: nothing of B's");
  assert.deepEqual(await withOrg(b.orgId, () => lookups(app, a)), none(), "bound to B: nothing of A's");
  const hostOfB = (await withOrg(a.orgId, () => app.pool.query("select * from base.cm_preorg_storefront_token($1, $2)", [sha256(a.storefrontToken), b.host]))).rows;
  assert.deepEqual(hostOfB.map((r) => [r.org_id, r.domain_org_id]), [[a.orgId, null]], "bound to A: B's host is not named");

  for (const input of [null, "%", `{${sha256(a.key)},${sha256(b.key)}}`]) {
    for (const bind of [undefined, a.orgId]) {
      for (const [name, call] of Object.entries(LOOKUPS)) {
        const [query, params] = call(a);
        const run = () => app.pool.query(query, params.map(() => input));
        const { rows } = await (bind ? withOrg(bind, run) : run());
        assert.deepEqual(rows.filter((r) => r.org_id !== null), [], `${name}(${input}) ${bind ? "bound" : "unbound"}: nothing`);
      }
    }
  }

  // The callers: a nested withOrg(B) inside withOrg(A) no longer reaches B's rows, and the same org still resolves after binding.
  const now = new Date();
  await withOrg(a.orgId, async () => {
    assert.equal(await personForSignIn(app.db, b.key, now), null);
    assert.equal(await accessForAnyOrgKey(app.db, b.key, now), null);
    assert.equal(await findAppByClientId(app.db, b.clientId), undefined);
    assert.equal(await resolveAppToken(app.db, b.appToken, now), null);
    assert.equal(await findClient(app.db, b.customerClientId), undefined);
    assert.equal(await principalOf(app.db, b.accessToken, now), null);
    assert.equal(await findOrgByStorefrontToken(app.db, sha256(b.storefrontToken)), undefined);
    for (const path of ["/cart/1:1", `/checkout/${b.cart.token}?key=${b.cart.key}`, `/orders/thanks?session_id=${b.sessionId}`]) {
      const host = path === "/cart/1:1" ? b.host : "engine.test";
      const found = await requestShop(app.db, new Request(`https://${host}${path}`));
      assert.ok(!(found.kind === "shop" && found.orgId === b.orgId), `${host}${path} does not name B`);
    }

    assert.equal((await personForSignIn(app.db, a.key, now))?.orgId, a.orgId);
    assert.equal((await accessForAnyOrgKey(app.db, a.key, now))?.actor.orgId, a.orgId);
    assert.equal((await findAppByClientId(app.db, a.clientId))?.orgId, a.orgId);
    assert.equal((await resolveAppToken(app.db, a.appToken, now))?.orgId, a.orgId);
    assert.equal((await findClient(app.db, a.customerClientId))?.orgId, a.orgId);
    assert.equal((await principalOf(app.db, a.accessToken, now))?.orgId, a.orgId);
    assert.equal((await findOrgByStorefrontToken(app.db, sha256(a.storefrontToken)))?.orgId, a.orgId);
    for (const path of ["/cart/1:1", `/checkout/${a.cart.token}?key=${a.cart.key}`, `/orders/thanks?session_id=${a.sessionId}`]) {
      const host = path === "/cart/1:1" ? a.host : "engine.test";
      assert.deepEqual(await requestShop(app.db, new Request(`https://${host}${path}`)), { kind: "shop", orgId: a.orgId }, `${host}${path}`);
    }
  });

  // The owner login binds nothing: it answers for both shops as it does today.
  assert.deepEqual(await lookups(admin, b), all(b.orgId), "the owner login: B's credentials name B");
});
