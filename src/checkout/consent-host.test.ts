// The checkout page's marketing box and discount box post to their shop's checkout path with no shop resolved first (route-classes: shopless).
// When the request's host is a shop's verified domain, the cart must be that shop's, as the page itself requires (src/shop/resolve.ts cartOrgs):
// one shop's domain cannot change another shop's checkout. A host that is no shop's domain (the API's own, behind a proxy) works as before.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { after, before, describe, test } from "node:test";
import { carts, checkoutSettings, checkouts } from "../db/schema.ts";
import { withOrg } from "../db/org-scope.ts";
import { registerMerchantAccount, registerPaymentAccount } from "../payments/accounts.ts";
import { MARKETING_KEY, PHONE_KEY, setMarketingChoice, setPagePhone } from "./consent.ts";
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

  test("Adyen checkouts save marketing consent and optional phone via providerSessionId and reject foreign hosts", async () => {
    const account = await withOrg(b.orgId, () => registerPaymentAccount(t.db, b.orgId, { paymentProvider: "adyen", merchantRef: `company-${randomUUID()}`, live: false, accepting: true }));
    const merchant = await withOrg(b.orgId, () => registerMerchantAccount(t.db, b.orgId, { providerAccountId: account.id, externalRef: `merch-${randomUUID()}`, currency: "CAD" }));
    const cartId = randomUUID();
    const checkoutId = randomUUID();
    const token = randomUUID().replaceAll("-", "");
    const key = randomUUID();
    const sessionId = `CS_ADYEN_${randomBytes(8).toString("hex")}`;
    await t.db.insert(carts).values({
      orgId: b.orgId,
      id: cartId,
      token,
      keySha256: createHash("sha256").update(key).digest("hex"),
      currency: "CAD",
    });
    await t.db.insert(checkouts).values({
      orgId: b.orgId,
      id: checkoutId,
      cartId,
      cartVersion: 1,
      status: "open",
      currency: "CAD",
      subtotalMinor: 1000n,
      totalMinor: 1000n,
      lines: [],
      expiresAt: new Date(Date.now() + 3_600_000),
      paymentProvider: "adyen",
      providerAccountId: account.id,
      merchantAccountId: merchant.id,
      providerSessionId: sessionId,
      stripeSessionId: null,
      checkoutHandle: randomBytes(32).toString("hex"),
    });

    // Foreign verified domain is rejected.
    assert.equal((await post("a.shop.test", `/checkouts/cn/${token}`, { sessionId, acceptsMarketing: true })).status, 404);
    assert.equal(await setMarketingChoice(t.db, token, "CS_WRONG_SESSION", true, b.orgId), false);

    // Marketing consent succeeds through both HTTP route and direct helper, updating checkout and cart.
    assert.equal((await post("b.shop.test", `/checkouts/cn/${token}`, { sessionId, acceptsMarketing: true })).status, 204);
    assert.deepEqual(await attributes(checkoutId), [{ key: MARKETING_KEY, value: "true" }]);
    const [cartAfterConsent] = await t.db.select({ a: carts.attributes }).from(carts).where(and(eq(carts.orgId, b.orgId), eq(carts.id, cartId)));
    assert.deepEqual(cartAfterConsent.a, [{ key: MARKETING_KEY, value: "true" }]);

    // Optional phone is refused when shippingPhone is not OPTIONAL, then saved and cleared when OPTIONAL.
    assert.equal(await setPagePhone(t.db, token, sessionId, "+1 416 555 0199", b.orgId), "refused");
    await t.db.insert(checkoutSettings).values({ orgId: b.orgId, shippingPhone: "OPTIONAL" })
      .onConflictDoUpdate({ target: checkoutSettings.orgId, set: { shippingPhone: "OPTIONAL" } });
    assert.equal((await post("b.shop.test", `/checkouts/cn/${token}`, { sessionId, phone: "+1 416 555 0199" })).status, 204);
    assert.deepEqual(await attributes(checkoutId), [
      { key: MARKETING_KEY, value: "true" },
      { key: PHONE_KEY, value: "+1 416 555 0199" },
    ]);
    assert.equal(await setPagePhone(t.db, token, sessionId, null, b.orgId), "saved");
    assert.deepEqual(await attributes(checkoutId), [{ key: MARKETING_KEY, value: "true" }]);
    assert.equal(await setPagePhone(t.db, token, sessionId, "+1 416 555 0199", a.orgId), "not_found");
  });
});
