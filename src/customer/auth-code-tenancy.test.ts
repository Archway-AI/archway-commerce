// A sign-in code belongs to the shop that issued it. Presenting it to another shop's token endpoint is refused there and does not spend it, so the
// shopper's own exchange at their shop still works. (Presenting it to the wrong client of the same shop still spends it: sign-in.test.ts.)
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { authorizeUrl, customerApp, form, hidden, newClient, pkce, REDIRECT, tokenRequest } from "./test-support.ts";
import type { Client, CustomerTestApp } from "./test-support.ts";

const FORM_HEADERS = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" };

describe("a sign-in code and other shops", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let c: CustomerTestApp;
  let a: Client;
  let b: Client;
  let restoreLog: () => void;
  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("authfix1_codeorg");
    const shopA = await seedShop(t.db);
    const shopB = await seedShop(t.db);
    c = customerApp(t.db, new FakeStripe());
    a = await newClient(t.db, shopA.orgId);
    b = await newClient(t.db, shopB.orgId);
  });
  after(async () => { restoreLog(); await t.drop(); });

  test("shop A's code sent to shop B's token endpoint is refused and still works at shop A", async () => {
    const { challenge, verifier } = pkce();
    const post = (path: string, fields: Record<string, string>) => c.app.request(`/authentication/${a.shop}${path}`, { method: "POST", headers: FORM_HEADERS, body: form(fields) });
    const page = await (await c.app.request(authorizeUrl(a, { challenge }))).text();
    const codePage = await (await post("/login/email", { ctx: hidden(page, "ctx"), email: "tenant@example.com" })).text();
    const back = new URL((await post("/login/code", { ctx: hidden(codePage, "ctx"), code: c.mailbox.codeFor("tenant@example.com") })).headers.get("location")!);
    const grant = { grant_type: "authorization_code", code: back.searchParams.get("code")!, redirect_uri: REDIRECT, code_verifier: verifier };

    assert.equal((await tokenRequest(c, b, grant)).status, 400);
    const own = await tokenRequest(c, a, grant);
    assert.equal(own.status, 200, await own.clone().text());
  });
});
