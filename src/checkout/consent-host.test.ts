// The checkout page's marketing box and discount box post to their shop's checkout path with no shop resolved first (route-classes: shopless).
// When the request's host is a shop's verified domain, the cart must be that shop's, as the page itself requires (src/shop/resolve.ts cartOrgs):
// one shop's domain cannot change another shop's checkout. A host that is no shop's domain (the API's own, behind a proxy) works as before.
import assert from "node:assert/strict";
import { and, eq } from "drizzle-orm";
import { after, before, describe, test } from "node:test";
import { checkouts } from "../db/schema.ts";
import { beginCheckout, FakeStripe, fakeDeps, seedShop, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

describe("the checkout boxes and the request's host", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let a: Shop;
  let b: Shop;
  let app: ReturnType<typeof testApp>;
  const stripe = new FakeStripe();
  before(async () => {
    t = await testDatabase("authfix1_cnhost");
    a = await seedShop(t.db);
    b = await seedShop(t.db, { stockA: 5 });
    await t.pool.query("insert into base.cm__domains(org_id, host, verified) values ($1, 'a.shop.test', true), ($2, 'b.shop.test', true)", [a.orgId, b.orgId]);
    app = testApp(t.db, fakeDeps(stripe));
  });
  after(async () => { await t?.drop(); });

  const post = (host: string, path: string, body: unknown) =>
    app.request(`https://${host}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: `https://${host}` }, body: JSON.stringify(body) });
  const attributes = async (id: string) => (await t.db.select({ a: checkouts.attributes }).from(checkouts).where(and(eq(checkouts.orgId, b.orgId), eq(checkouts.id, id))))[0].a;

  test("another shop's verified domain cannot set the marketing choice", async () => {
    const c = await beginCheckout(app, b, stripe, [{ variant: b.A, quantity: 1 }]);
    const res = await post("a.shop.test", `/checkouts/cn/${c.cart.token}`, { sessionId: c.sessionId, acceptsMarketing: true });
    assert.equal(res.status, 404);
    assert.deepEqual(await attributes(c.checkout.id), c.checkout.attributes);
  });

  test("another shop's verified domain cannot apply a discount code", async () => {
    const c = await beginCheckout(app, b, stripe, [{ variant: b.A, quantity: 1 }]);
    const res = await post("a.shop.test", `/checkouts/cn/${c.cart.token}/discount`, { key: c.cart.key, sessionId: c.sessionId, code: "SAVE10" });
    assert.equal(res.status, 404, await res.clone().text());
  });

  test("the cart's own domain, and a host that is no shop's domain, work as before", async () => {
    for (const host of ["b.shop.test", "engine.test"]) {
      const c = await beginCheckout(app, b, stripe, [{ variant: b.A, quantity: 1 }]);
      assert.equal((await post(host, `/checkouts/cn/${c.cart.token}`, { sessionId: c.sessionId, acceptsMarketing: true })).status, 204, host);
      const res = await post(host, `/checkouts/cn/${c.cart.token}/discount`, { key: c.cart.key, sessionId: c.sessionId, code: "SAVE10" });
      assert.equal(res.status, 200, `${host}: ${await res.clone().text()}`);
      assert.deepEqual(await res.json(), { discountCodes: ["SAVE10"] });
    }
  });
});
