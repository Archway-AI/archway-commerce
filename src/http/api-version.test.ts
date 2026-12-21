// One API version, 2026-10, for the Storefront API and the Customer Account API. Any other version is a 404 that names it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { shops } from "../db/schema.ts";
import { customerApp, newClient, signIn, SHOP_ID } from "../customer/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { API_VERSION } from "./api-version.ts";

const TOKEN = "api-version-storefront-token";
const refused = ["2026-07", "2026-04", "2027-01", "unstable", "latest"];

let t: Awaited<ReturnType<typeof testDatabase>>;
let restoreLog: () => void;
before(async () => {
  restoreLog = setLogSink(() => {});
  t = await testDatabase("apiver");
  const shop = await seedShop(t.db);
  await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") }).where(eq(shops.orgId, shop.orgId));
});
after(async () => { restoreLog(); await t.drop(); });

const supported = (body: { errors: { message: string; extensions: { code: string; supportedVersion: string } }[] }, version: string) => {
  assert.equal(body.errors[0].extensions.code, "UNSUPPORTED_API_VERSION");
  assert.equal(body.errors[0].extensions.supportedVersion, "2026-10");
  assert.ok(body.errors[0].message.includes(version) && body.errors[0].message.includes("2026-10"), body.errors[0].message);
};

describe("the supported API version", () => {
  test("is 2026-10, the version of the schema files and of Hydrogen 2026.10", () => assert.equal(API_VERSION, "2026-10"));

  test("Storefront API: 2026-10 answers, every other version is a 404 that names the supported one, even without a token", async () => {
    const app = await createApp(t.db, fakeDeps(new FakeStripe()));
    const post = (version: string, headers: Record<string, string> = { "x-shopify-storefront-access-token": TOKEN }) =>
      app.request(`/api/${version}/graphql.json`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ query: "{ shop { name } }" }) });
    const ok = await post("2026-10");
    assert.equal(ok.status, 200);
    assert.ok(((await ok.json()) as { data: { shop: { name: string } } }).data.shop.name);
    for (const version of refused) {
      const res = await post(version);
      assert.equal(res.status, 404, version);
      supported(await res.json() as never, version);
      assert.equal((await post(version, {})).status, 404, `${version} without a token`);
    }
  });

  test("Customer Account API: 2026-10 answers, every other version is a 404 that names the supported one", async () => {
    const c = customerApp(t.db, new FakeStripe());
    const shop = await seedShop(t.db);
    const client = await newClient(t.db, shop.orgId);
    const { tokens } = await signIn(c, client, "version@example.com");
    const post = (version: string, authorization = tokens.access_token) =>
      c.app.request(`/${SHOP_ID}/account/customer/api/${version}/graphql`, { method: "POST", headers: { "content-type": "application/json", authorization }, body: JSON.stringify({ query: "{ customer { id } }" }) });
    const ok = await post("2026-10");
    assert.equal(ok.status, 200);
    assert.ok(((await ok.json()) as { data: { customer: { id: string } } }).data.customer.id);
    for (const version of refused) {
      const res = await post(version);
      assert.equal(res.status, 404, version);
      supported(await res.json() as never, version);
    }
  });
});
