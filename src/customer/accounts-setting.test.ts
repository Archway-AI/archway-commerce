// Settings > Customer accounts, "disabled": turning accounts off ends sign-in and refresh, and turning them on again restores both.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { customerAccountSettings } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { authorizeUrl, customerApp, form, hidden, newClient, pkce, SHOP_ID, signIn, tokenRequest } from "./test-support.ts";
import type { Client, CustomerTestApp } from "./test-support.ts";

describe("customer accounts disabled", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let c: CustomerTestApp;
  let client: Client;
  let restoreLog: () => void;
  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("set1accounts");
    shop = await seedShop(t.db);
    c = customerApp(t.db, new FakeStripe());
    client = await newClient(t.db, shop.orgId);
  });
  after(async () => { restoreLog(); await t.drop(); });
  const set = (accounts: "DISABLED" | "OPTIONAL" | "REQUIRED") => t.db.insert(customerAccountSettings).values({ orgId: shop.orgId, accounts })
    .onConflictDoUpdate({ target: customerAccountSettings.orgId, set: { accounts } });

  test("with accounts disabled the sign-in page says so, and a refresh token stops working; enabled again, both work", async () => {
    const { tokens } = await signIn(c, client, "ada@example.com");
    await set("DISABLED");
    const page = await c.app.request(authorizeUrl(client, { challenge: pkce().challenge }));
    assert.equal(page.status, 403);
    assert.match(await page.text(), /turned customer accounts off/);
    const refresh = await tokenRequest(c, client, { grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    assert.equal(refresh.status, 400);
    assert.equal(((await refresh.json()) as { error: string }).error, "invalid_grant");
    await set("REQUIRED");
    assert.equal((await c.app.request(authorizeUrl(client, { challenge: pkce().challenge }))).status, 200);
    await signIn(c, client, "grace@example.com");
    assert.equal((await tokenRequest(c, client, { grant_type: "refresh_token", refresh_token: tokens.refresh_token })).status, 200, "the refresh token was never revoked, only refused while accounts were off");
  });

  test("a sign-in begun before accounts were turned off cannot send a code or make a customer", async () => {
    await set("OPTIONAL");
    const page = await (await c.app.request(authorizeUrl(client, { challenge: pkce().challenge }))).text();
    const ctx = hidden(page, "ctx");
    await set("DISABLED");
    const sent = c.mailbox.sent.length;
    const res = await c.app.request(`/authentication/${SHOP_ID}/login/email`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" }, body: form({ ctx, email: "late@example.com" }) });
    assert.equal(res.status, 403);
    assert.equal(c.mailbox.sent.length, sent, "no email was sent");
    const made = await t.pool.query("select count(*)::int as n from base.cm__customers where org_id = $1 and email = 'late@example.com'", [shop.orgId]);
    assert.equal(made.rows[0].n, 0, "no customer was made");
    await set("OPTIONAL");
  });
});
