// Per-region tax exemptions: Shopify's TaxExemption values, add and remove, shown on the customer, and honest about what checkout does with them.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { depthWorld } from "./depth-support.ts";
import type { DepthWorld } from "./depth-support.ts";
import { TAX_EXEMPTIONS, exemptionLabel, parseExemptions } from "./tax-exemptions.ts";

describe("tax exemption values (pure)", () => {
  test("the list is Shopify's 74 values", () => {
    assert.equal(TAX_EXEMPTIONS.length, 74);
    assert.equal(new Set(TAX_EXEMPTIONS).size, 74);
    for (const v of ["US_TX_RESELLER_EXEMPTION", "CA_BC_RESELLER_EXEMPTION", "CA_STATUS_CARD_EXEMPTION", "EU_REVERSE_CHARGE_EXEMPTION_RULE", "CA_SK_VPT_RESELLER_EXEMPTION"]) assert.ok(TAX_EXEMPTIONS.includes(v), v);
  });
  test("a list or a comma-separated string; unknown values are named; duplicates collapse", () => {
    assert.deepEqual(parseExemptions("CA_STATUS_CARD_EXEMPTION, US_TX_RESELLER_EXEMPTION"), ["CA_STATUS_CARD_EXEMPTION", "US_TX_RESELLER_EXEMPTION"]);
    assert.deepEqual(parseExemptions(["CA_STATUS_CARD_EXEMPTION", "CA_STATUS_CARD_EXEMPTION"]), ["CA_STATUS_CARD_EXEMPTION"]);
    assert.throws(() => parseExemptions(["US_XX_RESELLER_EXEMPTION"]), /US_XX_RESELLER_EXEMPTION/);
    assert.throws(() => parseExemptions(5), /list/);
  });
  test("labels read as words", () => {
    assert.equal(exemptionLabel("US_TX_RESELLER_EXEMPTION"), "US, TX: reseller exemption");
    assert.equal(exemptionLabel("CA_STATUS_CARD_EXEMPTION"), "CA: status card exemption");
    assert.equal(exemptionLabel("EU_REVERSE_CHARGE_EXEMPTION_RULE"), "EU: reverse charge exemption rule");
  });
});

describe("a customer's tax exemptions", () => {
  let d: DepthWorld;
  before(async () => { d = await depthWorld("cus4"); });
  after(async () => { await d.drop(); });

  test("add, show, add again (no change), remove", async () => {
    const c = await d.customer();
    const add = await d.api("POST", `/customers/${c.id}/tax-exemptions`, { taxExemptions: ["US_TX_RESELLER_EXEMPTION", "CA_STATUS_CARD_EXEMPTION"] });
    assert.equal(add.status, 200, add.text);
    assert.deepEqual(add.body.customer.taxExemptions, ["US_TX_RESELLER_EXEMPTION", "CA_STATUS_CARD_EXEMPTION"]);
    const again = await d.api("POST", `/customers/${c.id}/tax-exemptions`, { taxExemptions: "US_TX_RESELLER_EXEMPTION" });
    assert.equal(again.body.customer.version, add.body.customer.version, "adding what is there changes nothing");
    const events = (await d.outboxTopics(d.orgA, "customers/update")).filter((e) => e.payload.id === c.legacyId);
    assert.deepEqual(events.at(-1)!.payload.tax_exemptions, ["US_TX_RESELLER_EXEMPTION", "CA_STATUS_CARD_EXEMPTION"]);
    const rm = await d.api("DELETE", `/customers/${c.id}/tax-exemptions`, { taxExemptions: ["US_TX_RESELLER_EXEMPTION"] });
    assert.deepEqual(rm.body.customer.taxExemptions, ["CA_STATUS_CARD_EXEMPTION"]);
    assert.deepEqual((await d.api("GET", `/customers/${c.id}`)).body.taxExemptions, ["CA_STATUS_CARD_EXEMPTION"]);
  });

  test("an unknown value is a userError and changes nothing; the boolean flag is separate", async () => {
    const c = await d.customer({ taxExempt: true });
    const r = await d.api("POST", `/customers/${c.id}/tax-exemptions`, { taxExemptions: ["MARS_RESELLER_EXEMPTION"] });
    assert.equal(r.status, 400);
    assert.deepEqual(r.body.userErrors[0].field, ["taxExemptions"]);
    const got = (await d.api("GET", `/customers/${c.id}`)).body;
    assert.deepEqual([got.taxExemptions, got.taxExempt], [[], true]);
  });

  test("create and update take taxExemptions in the customer input and replace the list", async () => {
    const made = await d.api("POST", "/customers", { email: d.email(), taxExemptions: ["CA_BC_RESELLER_EXEMPTION"] });
    assert.equal(made.status, 201, made.text);
    const upd = await d.api("PATCH", `/customers/${made.body.id}`, { taxExemptions: ["EU_REVERSE_CHARGE_EXEMPTION_RULE"], expectedVersion: made.body.version });
    assert.equal(upd.status, 200, upd.text);
    assert.deepEqual((await d.api("GET", `/customers/${made.body.id}`)).body.taxExemptions, ["EU_REVERSE_CHARGE_EXEMPTION_RULE"]);
  });

  test("the picker's list is served and says what checkout honours", async () => {
    const r = await d.api("GET", "/tax-exemptions");
    assert.equal(r.body.taxExemptions.length, 74);
    assert.match(r.body.note, /taxExempt flag/);
  });

  test("another shop's customer cannot be changed", async () => {
    const theirs = await d.customer({}, d.apiB);
    assert.equal((await d.api("POST", `/customers/${theirs.id}/tax-exemptions`, { taxExemptions: ["CA_STATUS_CARD_EXEMPTION"] })).status, 404);
    assert.deepEqual((await d.apiB("GET", `/customers/${theirs.id}`)).body.taxExemptions, []);
  });
});
