// M8 (SECURITY-REVIEW.md): the grant is the scopes the client asked for AND is registered for, it survives a refresh, and the account API
// refuses a token that was not granted customer-account-api:full.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { registerClient, shopNumber } from "./clients.ts";
import { REDIRECT, customerApp, newClient, query, signIn, tokenRequest } from "./test-support.ts";
import type { Client, CustomerTestApp } from "./test-support.ts";

const WHO = "query { customer { emailAddress { emailAddress } } }";
const FULL = "customer-account-api:full";

describe("OAuth scopes (M8)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let c: CustomerTestApp;
  let full: Client;
  let signInOnly: Client;
  let restoreLog: () => void;
  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("scopes");
    shop = await seedShop(t.db);
    c = customerApp(t.db, new FakeStripe());
    full = await newClient(t.db, shop.orgId);
    const made = await registerClient(t.db, shop.orgId, { redirectUris: [REDIRECT], scopes: ["openid", "email"] });
    signInOnly = { clientId: made.clientId, clientSecret: made.clientSecret!, shop: shopNumber(shop.orgId) };
  });
  after(async () => { restoreLog(); await t.drop(); });

  const claims = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString()) as Record<string, unknown>;

  test("a client registered for sign-in only gets no account access even when it asks for it", async () => {
    const { tokens } = await signIn(c, signInOnly, "a@example.com", { scope: `openid email ${FULL}` });
    assert.equal(tokens.scope, "openid email");
    assert.equal((await query(c, tokens.access_token, WHO)).status, 403, "the resource server enforces the grant");
    assert.equal(claims(tokens.id_token).email, "a@example.com", "it did get the identity it was allowed");
  });

  test("a client that asks only for identity gets only identity, and a refresh keeps that set", async () => {
    const { tokens } = await signIn(c, full, "b@example.com", { scope: "openid" });
    assert.equal(tokens.scope, "openid");
    assert.equal(claims(tokens.id_token).email, undefined, "no email scope, no email claim");
    assert.equal((await query(c, tokens.access_token, WHO)).status, 403);
    const refreshed = await tokenRequest(c, full, { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    assert.equal(refreshed.status, 200);
    const next = await refreshed.json() as { access_token: string; scope: string; refresh_token: string };
    assert.equal(next.scope, "openid", "a refresh never widens the grant");
    assert.equal((await query(c, next.access_token, WHO)).status, 403);
  });

  test("a client that asks for everything it is registered for gets it, through a refresh too; unknown scopes are dropped", async () => {
    const { tokens } = await signIn(c, full, "c@example.com", { scope: `openid email ${FULL} offline_access made-up` });
    assert.equal(tokens.scope, `openid email ${FULL}`);
    assert.equal((await query(c, tokens.access_token, WHO)).status, 200);
    const next = await (await tokenRequest(c, full, { grant_type: "refresh_token", refresh_token: tokens.refresh_token })).json() as { access_token: string; scope: string };
    assert.equal(next.scope, `openid email ${FULL}`);
    assert.equal((await query(c, next.access_token, WHO)).status, 200);
  });

  test("a registered scope list must hold known scopes and openid", async () => {
    await assert.rejects(registerClient(t.db, shop.orgId, { redirectUris: ["https://shop.test/cb2"], scopes: ["email"] }), /scopes/);
    await assert.rejects(registerClient(t.db, shop.orgId, { redirectUris: ["https://shop.test/cb3"], scopes: ["openid", "admin"] }), /scopes/);
  });
});
