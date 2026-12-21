// Settings > General: one governed write, PATCH /shop (cm.shop.update), carries every field of the page. Shopify has no shopUpdate
// mutation, so the body uses the names of Shopify's Shop object: email, contactEmail, ianaTimezone, address, unitSystem, weightUnit,
// currencyFormats { moneyFormat, moneyWithCurrencyFormat, moneyInEmailsFormat, moneyWithCurrencyInEmailsFormat }, orderNumberFormatPrefix and Suffix.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";

describe("Settings > General", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("set1general"); });
  after(async () => { await s.dropAll(); });
  const events = async () => (await s.t_pool_rows("select payload from base.cm__outbox where org_id = $1 and topic = 'shop/update' and payload ? 'changed' order by created_at", [s.orgId])).map((r) => r.payload);
  const shop = async () => (await s.admin("GET", "/shop")).json;

  test("a shop that never saved the page reads the engine's defaults, with the formats derived from the money format", async () => {
    const now = await shop();
    assert.deepEqual([now.unitSystem, now.weightUnit, now.contactEmail, now.orderNumberFormatPrefix, now.orderNumberFormatSuffix], ["METRIC_SYSTEM", "GRAMS", null, "#", ""]);
    assert.equal(now.currencyFormats.moneyFormat, "${{amount}}");
    assert.equal(now.currencyFormats.moneyWithCurrencyFormat, `\${{amount}} ${now.currencyCode}`);
    assert.equal(now.currencyFormats.moneyInEmailsFormat, "${{amount}}");
    assert.equal(now.currencyFormats.moneyWithCurrencyInEmailsFormat, `\${{amount}} ${now.currencyCode}`);
  });

  test("one request saves the whole page: one version, one shop/update event naming what changed, and the storefront follows", async () => {
    const before = await shop();
    const count = (await events()).length;
    const res = await s.admin("PATCH", "/shop", {
      name: "Maple & Co", email: "owner@maple.example", contactEmail: "help@maple.example", ianaTimezone: "America/Toronto",
      address: { address1: "1 Main St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1", phone: "+14165550100", company: "Maple Inc" },
      unitSystem: "IMPERIAL_SYSTEM", weightUnit: "POUNDS",
      currencyFormats: { moneyFormat: "${{amount_no_decimals}}", moneyWithCurrencyFormat: "${{amount}} CAD", moneyInEmailsFormat: "${{amount}} email", moneyWithCurrencyInEmailsFormat: "${{amount}} CAD email" },
      orderNumberFormatPrefix: "MPL-", orderNumberFormatSuffix: "-CA", expectedVersion: before.version,
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.unchanged, false);
    assert.equal(res.json.version, before.version + 1);
    const now = await shop();
    assert.deepEqual([now.contactEmail, now.unitSystem, now.weightUnit, now.orderNumberFormatPrefix, now.orderNumberFormatSuffix, now.address.phone], ["help@maple.example", "IMPERIAL_SYSTEM", "POUNDS", "MPL-", "-CA", "+14165550100"]);
    assert.deepEqual(now.currencyFormats, { moneyFormat: "${{amount_no_decimals}}", moneyWithCurrencyFormat: "${{amount}} CAD", moneyInEmailsFormat: "${{amount}} email", moneyWithCurrencyInEmailsFormat: "${{amount}} CAD email" });
    const all = await events();
    assert.equal(all.length, count + 1);
    assert.deepEqual(all.at(-1).changed, ["name", "email", "contactEmail", "ianaTimezone", "address", "unitSystem", "weightUnit", "currencyFormats", "orderNumberFormatPrefix", "orderNumberFormatSuffix"]);
    assert.equal((await s.gql("{ shop { name moneyFormat } }")).data.shop.moneyFormat, "${{amount_no_decimals}}");
    // The prefix and suffix are the ones a new order's name is made from (db/0094's trigger reads the shop row).
    const { rows } = await s.t_pool_rows_raw("select order_number_format_prefix p, order_number_format_suffix x from base.cm__shops where org_id = $1", [s.orgId]);
    assert.deepEqual([rows[0].p, rows[0].x], ["MPL-", "-CA"]);
  });

  test("the same request again changes nothing: no version, no event", async () => {
    const before = await shop();
    const count = (await events()).length;
    const again = await s.admin("PATCH", "/shop", { unitSystem: "IMPERIAL_SYSTEM", currencyFormats: { moneyFormat: "${{amount_no_decimals}}" }, contactEmail: "help@maple.example" });
    assert.equal(again.status, 200);
    assert.equal(again.json.unchanged, true);
    assert.equal(again.json.version, before.version);
    assert.equal((await events()).length, count);
  });

  test("a partial currencyFormats changes only the formats it names; null brings back the derived one", async () => {
    await s.ok("PATCH", "/shop", { currencyFormats: { moneyInEmailsFormat: "{{amount}} EUR" } });
    let now = await shop();
    assert.equal(now.currencyFormats.moneyInEmailsFormat, "{{amount}} EUR");
    assert.equal(now.currencyFormats.moneyWithCurrencyFormat, "${{amount}} CAD");
    await s.ok("PATCH", "/shop", { currencyFormats: { moneyWithCurrencyFormat: null, moneyInEmailsFormat: null } });
    now = await shop();
    assert.equal(now.currencyFormats.moneyWithCurrencyFormat, `\${{amount_no_decimals}} ${now.currencyCode}`);
    assert.equal(now.currencyFormats.moneyInEmailsFormat, "${{amount_no_decimals}}");
  });

  test("a stale expectedVersion is a 409 that changes nothing and queues nothing", async () => {
    const before = await shop();
    const count = (await events()).length;
    const stale = await s.admin("PATCH", "/shop", { name: "Stale Name", expectedVersion: before.version - 1 });
    assert.equal(stale.status, 409);
    assert.match(String(stale.json.error), /current version is/);
    assert.deepEqual(await shop(), before);
    assert.equal((await events()).length, count);
  });

  test("the page's version moves only when the store details change, not when an order or a customer arrives", async () => {
    const before = await shop();
    await s.t_pool_rows("update base.cm__shops set version = version + 5 where org_id = $1", [s.orgId]); // what orders and customers do
    assert.equal((await shop()).version, before.version, "the version the page reads did not move");
    const saved = await s.admin("PATCH", "/shop", { name: "Still Saves", expectedVersion: before.version });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.version, before.version + 1);
  });

  test("null clears the contact email; a mistake is refused naming the field, and changes nothing", async () => {
    await s.ok("PATCH", "/shop", { contactEmail: null });
    assert.equal((await shop()).contactEmail, null);
    const before = await shop();
    for (const [body, field] of [
      [{ unitSystem: "SI" }, ["unitSystem"]], [{ weightUnit: "STONE" }, ["weightUnit"]], [{ contactEmail: "nope" }, ["contactEmail"]],
      [{ currencyFormats: { moneyFormat: "no placeholder" } }, ["currencyFormats", "moneyFormat"]], [{ currencyFormats: { moneyFormat: null } }, ["currencyFormats", "moneyFormat"]],
      [{ currencyFormats: { other: "x" } }, ["currencyFormats", "other"]], [{ orderNumberFormatPrefix: "x".repeat(33) }, ["orderNumberFormatPrefix"]],
      [{ orderNumberFormatSuffix: 5 }, ["orderNumberFormatSuffix"]], [{ expectedVersion: "one" }, ["expectedVersion"]],
    ] as const) {
      const res = await s.admin("PATCH", "/shop", body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.deepEqual(res.json.userErrors[0].field, field, JSON.stringify(body));
    }
    assert.deepEqual(await shop(), before);
  });

  test("an empty prefix and suffix are allowed (Shopify lets a shop use none)", async () => {
    await s.ok("PATCH", "/shop", { orderNumberFormatPrefix: "", orderNumberFormatSuffix: "" });
    const now = await shop();
    assert.deepEqual([now.orderNumberFormatPrefix, now.orderNumberFormatSuffix], ["", ""]);
  });

  test("the GAP route reads and writes the same columns, so the two never disagree", async () => {
    await s.ok("PATCH", "/shop/details", { orderNumberFormatPrefix: "G-", moneyFormat: "G {{amount}}" });
    const now = await shop();
    assert.equal(now.orderNumberFormatPrefix, "G-");
    assert.equal(now.currencyFormats.moneyFormat, "G {{amount}}");
  });
});
