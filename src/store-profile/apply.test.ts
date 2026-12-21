// Against a real admin API: a synthetic store-profile.json is applied through the governed endpoints, a second apply changes
// nothing, the export of the shop plans nothing, and a zone the file does not name is kept.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { applyProfile, readSnapshot } from "./apply.ts";
import { exportProfile, parseStoreProfile, planProfile } from "./profile.ts";

const PROFILE = {
  version: 1,
  description: "A synthetic shop for the apply test",
  shop: { contactEmail: "hello@synthetic-supply.example", ianaTimezone: "America/Toronto" },
  brand: { slogan: "Small batches", shortDescription: "Goods made slowly" },
  checkoutTheme: { accentColor: "#7C3AED", borderRadiusPx: 4, fontFamily: "serif", emailFooterNote: "Thanks for shopping small" },
  checkoutSettings: { emailMarketingPreselectCountries: ["US"], shippingPhone: "OPTIONAL" },
  checkoutBlocks: [{ id: "review", type: "quote_card", slot: "before_pay_button", enabled: true, order: 1, quote: "Very helpful", attribution: "Visitor" }],
  policies: [{ type: "REFUND_POLICY", body: "Returns within 30 days." }],
  notifications: { order_confirmation: { subject: "Thanks for order {{ name }}", heading: "Thank you!" }, shipping_confirmation: { ctaLabel: "Follow your parcel" } },
  shippingRates: { zones: [{ name: "Domestic", countries: ["CA"], rates: [{ name: "Standard", kind: "flat", amountMinor: "700" }, { name: "Express", kind: "flat", amountMinor: "1500" }] }] },
  markets: [{ handle: "us", name: "United States", regions: ["US"], baseCurrency: "USD" }],
  exchangeRates: [{ quoteCurrency: "USD", rate: "0.7300" }],
};

describe("applying a store profile through the admin API", () => {
  let w: OrderWorld;
  const api = (method: string, path: string, body?: unknown) => w.admin(method, path, body);
  before(async () => {
    w = await orderWorld("storeprofile");
  });
  after(async () => {
    await w.done();
  });

  test("the first apply makes every change, and the shop then reads as the file says", async () => {
    const kept = await w.admin("POST", "/shipping/zones", { name: "Not in the file", countries: ["GB"] });
    assert.equal(kept.status, 201);
    const result = await applyProfile(api, parseStoreProfile(PROFILE));
    assert.equal(result.failed, null, JSON.stringify(result.failed));
    assert.equal(result.applied.length, 13, result.applied.map((s) => `${s.method} ${s.path}`).join("\n"));

    const shop = (await w.admin("GET", "/shop")).json;
    assert.equal(shop.contactEmail, "hello@synthetic-supply.example");
    assert.equal(shop.brand.slogan, "Small batches");
    assert.equal((await w.admin("GET", "/checkout-theme")).json.theme.fontFamily, "serif");
    assert.deepEqual((await w.admin("GET", "/checkout-blocks")).json.blocks, PROFILE.checkoutBlocks);
    assert.deepEqual((await w.admin("GET", "/checkout-settings")).json.emailMarketingPreselectCountries, ["US"]);
    const n = (await w.admin("GET", "/notifications/order_confirmation")).json.notification;
    assert.equal(n.subject, "Thanks for order {{ name }}");
    assert.equal(n.copy.heading, "Thank you!");
    const zones = (await w.admin("GET", "/shipping")).json.zones;
    assert.deepEqual(zones.map((z: { name: string }) => z.name).sort(), ["Domestic", "Not in the file"], "a zone the file does not name is kept");
    assert.deepEqual(zones.find((z: { name: string }) => z.name === "Domestic").rates.map((r: { name: string; amountMinor: string }) => `${r.name} ${r.amountMinor}`), ["Standard 700", "Express 1500"]);
  });

  test("a second apply changes nothing: no request is sent and no version moves", async () => {
    const before = await readSnapshot(api);
    const again = await applyProfile(api, parseStoreProfile(PROFILE));
    assert.deepEqual(again.applied, []);
    assert.equal(again.failed, null);
    assert.deepEqual(await readSnapshot(api), before);
  });

  test("the shop's export plans nothing on the same shop, and an edited file changes only what it changes", async () => {
    const snapshot = await readSnapshot(api);
    const exported = exportProfile(snapshot);
    assert.deepEqual(planProfile(snapshot, parseStoreProfile(JSON.parse(JSON.stringify(exported)))), []);
    assert.ok(!JSON.stringify(exported).includes("token"), "the export holds settings only");

    const edited = parseStoreProfile({ ...PROFILE, shippingRates: { zones: [{ name: "Domestic", countries: ["CA"], rates: [{ name: "Standard", kind: "flat", amountMinor: "800" }] }] } });
    const result = await applyProfile(api, edited);
    assert.deepEqual(result.applied.map((s) => s.method + " " + s.path.replace(/[0-9a-f-]{36}/, "{id}")), ["PATCH /shipping/rates/{id}"]);
  });

  test("a refused write stops the apply and names the step", async () => {
    const result = await applyProfile(api, parseStoreProfile({ version: 1, policies: [{ type: "NOT_A_POLICY", body: "x" }], brand: { slogan: "Later" } }));
    assert.equal(result.applied.length, 1, "the brand step ran before the refused one");
    assert.equal(result.failed?.step.path, "/policies");
    assert.equal(result.failed?.status, 400);
  });

  // A value from the file that goes into a request path is encoded, so "}", "/", "?" and "#" in a zone's name cannot change the path.
  test("a zone whose name holds } / ? # gets its rates", async () => {
    const name = "North } / ? # zone";
    const result = await applyProfile(api, parseStoreProfile({ version: 1, shippingRates: { zones: [{ name, countries: ["MX"], rates: [{ name: "Ground", kind: "flat", amountMinor: "900" }] }] } }));
    assert.equal(result.failed, null, JSON.stringify(result.failed));
    const zone = (await w.admin("GET", "/shipping")).json.zones.find((z: { name: string }) => z.name === name);
    assert.ok(zone, "the zone was made with its name as written");
    assert.deepEqual(zone.rates.map((r: { name: string }) => r.name), ["Ground"]);
    assert.deepEqual((await applyProfile(api, parseStoreProfile({ version: 1, shippingRates: { zones: [{ name, countries: ["MX"], rates: [{ name: "Ground", kind: "flat", amountMinor: "900" }] }] } }))).applied, []);
  });
});
