// Store details after setup:
// - GAP (/shop/details, cm.shop.details_update): contact email, money format, order number format, staff notifications, address.
// - OPS (/shop, cm.shop.update): name, email, time zone and address.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createCatalogPort } from "../catalog/port.ts";
import { seedShop } from "../checkout/test-support.ts";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { ACTIONS } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { orderWorld } from "../orders/test-support.ts";

test("shop edits update the storefront and apply the order format only to future orders", async () => {
  const w = await orderWorld("details");
  try {
    const other = await seedShop(w.db);
    const beforeOrder = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const patch = {
      name: "North Shop", contactEmail: "help@north.example", address: { address1: "22 Main", city: "Ottawa", countryCode: "CA" },
      moneyFormat: "CAD {{amount}}", orderNumberFormatPrefix: "N-", orderNumberFormatSuffix: "-CA",
      staffNotificationAddresses: ["staff@north.example"],
    };
    // The recipient list is guarded by the digest of the list the caller read; a write without it is refused (details-version.test.ts).
    const digest = (await w.admin("GET", "/shop/details")).json.shop.staffNotificationDigest as string;
    const changed = await w.ok("PATCH", "/shop/details", { ...patch, expectedDigest: digest });
    for (const [key, value] of Object.entries(patch)) assert.deepEqual(changed.shop[key], value, key);
    assert.deepEqual((await w.admin("GET", "/shop/details")).json.shop, changed.shop);
    assert.equal((await createCatalogPort(w.db, w.shop.orgId).shop()).moneyFormat, patch.moneyFormat);
    assert.equal((await createCatalogPort(w.db, other.orgId).shop()).moneyFormat, "${{amount}}");
    const afterOrder = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const name = `N-${afterOrder.number}-CA`;
    assert.equal((await w.admin("GET", "/orders/" + beforeOrder.number)).json.order.name, `#${beforeOrder.number}`);
    assert.deepEqual((await w.admin("GET", "/orders?query=" + name)).json.orders.map((o: { name: string }) => o.name), [name]);
    const bad = await w.admin("PATCH", "/shop/details", { contactEmail: "invalid" });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json.userErrors[0].field, ["contactEmail"]);
    assert.equal((await w.events("shop/update")).length, 1);
    const moved = await w.ok("PATCH", "/shop/details", { address: { address1: "4 Bank St" } });
    assert.deepEqual(moved.shop.address, { ...patch.address, address1: "4 Bank St" });
    assert.equal((await w.admin("GET", "/shop/details")).json.shop.contactEmail, patch.contactEmail);
  } finally { await w.done(); }
});

describe("store details", () => {
  test("cm.shop.update is a registered action with an executor, moves no money, and needs a person (level 1)", () => {
    assert.equal(ACTIONS["cm.shop.update"].movesMoney, false);
    assert.equal(DEFAULT_RULES["cm.shop.update"].level, 1);
    assert.equal(typeof buildExecutors({})["cm.shop.update"], "function");
  });

  describe("through the real app", () => {
    let s: MockShop;
    before(async () => { s = await mockShop("shopdetails"); });
    after(async () => { await s.dropAll(); });
    const events = async () => (await s.t_pool_rows("select payload from base.cm__outbox where org_id = $1 and topic = 'shop/update' and payload ? 'changed' order by created_at", [s.orgId])).map((r) => r.payload);

    test("details start with the setup values and nothing else", async () => {
      const res = await s.admin("GET", "/shop");
      assert.equal(res.status, 200);
      assert.deepEqual([typeof res.json.name, res.json.email, res.json.ianaTimezone, res.json.address, res.json.currencyCode.length], ["string", null, null, null, 3]);
    });

    test("name, email, time zone and address change together, read back, reach the Storefront API and queue one event", async () => {
      const before = (await s.admin("GET", "/shop")).json;
      const address = { address1: "1 Main St", city: "Toronto", provinceCode: "ON", countryCode: "ca", zip: "M5V 1A1", phone: "+14165550100" };
      const res = await s.admin("PATCH", "/shop", { name: "  Maple & Co  ", email: "hello@maple.example", ianaTimezone: "America/Toronto", address });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(res.json.unchanged, false);
      assert.equal(res.json.version, before.version + 1);
      const now = (await s.admin("GET", "/shop")).json;
      assert.deepEqual([now.name, now.email, now.ianaTimezone, now.address.countryCode, now.address.zip, now.currencyCode, now.countryCode], ["Maple & Co", "hello@maple.example", "America/Toronto", "CA", "M5V 1A1", before.currencyCode, before.countryCode]);
      const { data } = await s.gql("{ shop { name } }");
      assert.equal(data.shop.name, "Maple & Co");
      const [event] = await events();
      assert.deepEqual(event.changed, ["name", "email", "ianaTimezone", "address"]);
      assert.deepEqual([event.name, event.email, event.version], ["Maple & Co", "hello@maple.example", before.version + 1]);
    });

    test("the same request again changes nothing: no version, no event", async () => {
      const before = (await s.admin("GET", "/shop")).json;
      const count = (await events()).length;
      const again = await s.admin("PATCH", "/shop", { name: "Maple & Co", ianaTimezone: "America/Toronto" });
      assert.equal(again.json.unchanged, true);
      assert.equal(again.json.version, before.version);
      assert.equal((await events()).length, count);
    });

    test("a change to one field leaves the others, and null clears the address", async () => {
      await s.ok("PATCH", "/shop", { email: "orders@maple.example" });
      let now = (await s.admin("GET", "/shop")).json;
      assert.deepEqual([now.name, now.email, now.ianaTimezone], ["Maple & Co", "orders@maple.example", "America/Toronto"]);
      assert.equal((await events()).at(-1).changed.join(), "email");
      await s.ok("PATCH", "/shop", { address: null });
      now = (await s.admin("GET", "/shop")).json;
      assert.equal(now.address, null);
    });

    test("a mistake is refused in Shopify's userErrors shape, naming the field, and changes nothing", async () => {
      const before = (await s.admin("GET", "/shop")).json;
      for (const [body, field] of [
        [{ name: "   " }, ["name"]], [{ email: "not-an-email" }, ["email"]], [{ ianaTimezone: "Mars/Olympus" }, ["ianaTimezone"]],
        [{ address: { countryCode: "CAN" } }, ["address", "countryCode"]], [{ address: { street: "x" } }, ["address", "street"]], [{ currency: "EUR" }, ["currency"]], [{ nmae: "typo" }, ["nmae"]],
      ] as const) {
        const res = await s.admin("PATCH", "/shop", body);
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.deepEqual(res.json.userErrors[0].field, field, JSON.stringify(body));
        assert.equal(res.json.userErrors[0].code, "INVALID");
      }
      assert.equal((await s.admin("PATCH", "/shop", {})).status, 400);
      assert.deepEqual((await s.admin("GET", "/shop")).json, before);
    });

    test("a caller with no key is refused", async () => {
      assert.equal((await s.admin("PATCH", "/shop", { name: "X" }, null)).status, 401);
      assert.equal((await s.admin("GET", "/shop", undefined, null)).status, 401);
    });
  });
});
