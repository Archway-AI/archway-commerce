// Per-product tax codes (db/0883): a product may name its provider tax code, and every tax quote for its lines carries it. A product without one
// sends exactly what was sent before codes existed, so the provider account's default applies.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { beginCheckout } from "../checkout/test-support.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { withOrg } from "../db/org-scope.ts";
import { products, shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { editOrder } from "../orders/edit.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { FakeStripe } from "../checkout/test-support.ts";
import { anrokTaxProvider } from "./anrok-adapter.ts";
import { avalaraTaxProvider } from "./avalara-adapter.ts";
import { FakeAnrok } from "./fake-anrok.ts";
import { FakeAvalara } from "./fake-avalara.ts";
import { quoteTax, type TaxQuoteInput } from "./quote.ts";
import { emptyDrafts } from "../importer/model.ts";
import { readProductsCsv } from "../importer/shopify-csv.ts";
import { parseOverviewParams } from "../reports/overview.ts";

const ADDRESS = { address1: "1 King St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 2T6" };
const quoteInput = (taxCode?: string | null): TaxQuoteInput => ({
  scope: "codes", currency: "CAD", shippingMinor: 500n, exempt: false,
  address: { country: "CA", state: "ON", postalCode: "M5V 2T6", city: "Toronto", line1: "1 King St", line2: null },
  lines: [{ reference: "coded", quantity: 1, amountMinor: 1000n, ...(taxCode === undefined ? {} : { taxCode }) }, { reference: "plain", quantity: 2, amountMinor: 2000n }],
});

describe("Home KPI query against /reports/overview", () => {
  test("parseOverviewParams accepts the calendar-day query the admin Home page sends", () => {
    const q: Record<string, string> = { from: "2026-11-30", to: "2026-12-06", timezone: "Pacific/Kiritimati", compare: "none", interval: "day" };
    const parsed = parseOverviewParams((name) => q[name]);
    assert.deepEqual(parsed.range, { from: "2026-11-30", to: "2026-12-06", interval: "day", timezone: "Pacific/Kiritimati" });
    assert.equal(parsed.comparisonRange, null);
  });
});

describe("Stripe Tax calculation", () => {
  test("sends tax_code for a line with a code and no tax_code key for a line without one or with null", async () => {
    const stripe = new FakeStripe();
    stripe.taxRateBps = 1300;
    await quoteTax("stripe_tax", stripe as unknown as StripePort, quoteInput("txcd_99999999"));
    await quoteTax("stripe_tax", stripe as unknown as StripePort, quoteInput(null));
    const [coded, nulled] = stripe.taxCalls.map((call) => call.line_items!);
    assert.equal(coded[0].tax_code, "txcd_99999999");
    assert.equal("tax_code" in coded[1], false);
    assert.equal(nulled.some((l) => "tax_code" in l), false);
  });
});

for (const provider of ["avalara", "anrok"] as const) {
  test(`${provider} request carries the line's tax code only when it has one`, async (t: TestContext) => {
    const fake = provider === "avalara" ? new FakeAvalara() : new FakeAnrok();
    const url = await fake.start();
    t.after(() => fake.stop());
    const tax = fake instanceof FakeAvalara
      ? avalaraTaxProvider({ ...fake.credentials, environment: "sandbox" }, { baseUrl: url, env: {} })
      : anrokTaxProvider({ ...fake.credentials, environment: "sandbox" }, { baseUrl: url, env: {} });
    const sent: Record<string, any>[] = [];
    const fetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", (target: string, init?: RequestInit) => {
      if (typeof init?.body === "string") sent.push(JSON.parse(init.body));
      return fetch(target, init);
    });
    const result = await tax.calculateTax({ ...quoteInput("P0000000"), key: randomUUID() }, { timeoutMs: 2000, retries: 1 });
    assert.ok(result.ok);
    const lines: Record<string, any>[] = provider === "avalara" ? sent.at(-1)!.lines : sent.at(-1)!.lineItems;
    if (provider === "avalara") {
      assert.deepEqual(lines.map((l) => [l.number, l.taxCode]), [["coded", "P0000000"], ["plain", undefined], ["shipping", "FR020100"]]);
    } else {
      assert.deepEqual(lines.map((l) => [l.id, l.productExternalId]), [["coded", "P0000000"], ["plain", "plain"], ["shipping", "shipping"]]);
    }
  });
}

test("a product CSV's optional Tax Code column sets or clears the code, and a file without it leaves the code alone", () => {
  const read = (csv: string) => { const into = emptyDrafts(); readProductsCsv(csv, "USD", into); assert.deepEqual(into.errors, []); return into.products; };
  const [coded, cleared] = read("Handle,Title,Variant Price,Tax Code\ncoded,Coded,1.00,txcd_99999999\ncleared,Cleared,1.00,");
  assert.deepEqual([coded.taxCode, cleared.taxCode], ["txcd_99999999", null]);
  assert.equal("taxCode" in read("Handle,Title,Variant Price\nshopify,Shopify,1.00")[0], false);
});

test("Shopify's own Variant Tax Code column is read too, and with both columns the populated one wins", () => {
  const read = (csv: string) => { const into = emptyDrafts(); readProductsCsv(csv, "USD", into); assert.deepEqual(into.errors, []); return into.products.map((p) => p.taxCode); };
  assert.deepEqual(read("Handle,Title,Variant Price,Variant Tax Code\nshopify,Shopify,1.00,P0000000\nempty,Empty,1.00,"), ["P0000000", null]);
  assert.deepEqual(read("Handle,Title,Variant Price,Tax Code,Variant Tax Code\nours,Ours,1.00,txcd_99999999,\ntheirs,Theirs,1.00,,PC040100\nboth,Both,1.00,txcd_1,P1\nnone,None,1.00,,"),
    ["txcd_99999999", "PC040100", "txcd_1", null]);
});

describe("product tax codes end to end", () => {
  let w: OrderWorld;
  let productId: string;
  before(async () => {
    w = await orderWorld("taxcodes", { stockA: 50 });
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxRateBps = 1300;
    [{ id: productId }] = await w.db.select({ id: products.id }).from(products).where(and(eq(products.orgId, w.shop.orgId), eq(products.handle, "tee")));
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  const setCode = (taxCode: string | null) => w.db.update(products).set({ taxCode }).where(and(eq(products.orgId, w.shop.orgId), eq(products.id, productId)));
  const lastTaxLines = () => w.stripe.taxCalls.at(-1)!.line_items!;

  test("product create and update validate the code, trim it, clear it with null or empty, and return it", async () => {
    const created = await w.ok("POST", "/products", { title: "Coded", handle: "coded", taxCode: "txcd_99999999" }, 201);
    const read = async () => (await w.admin("GET", `/products/${created.id}`)).json;
    assert.equal((await read()).taxCode, "txcd_99999999");
    let version = (await read()).version;
    for (const [given, stored] of [["  P0000000 ", "P0000000"], ["PC040100", "PC040100"], [null, null], ["anrok:svc.1-a", "anrok:svc.1-a"], ["", null]] as const) {
      ({ version } = await w.ok("PATCH", `/products/${created.id}`, { expectedVersion: version, taxCode: given }));
      assert.equal((await read()).taxCode, stored, `given ${JSON.stringify(given)}`);
    }
    for (const bad of ["txcd 99999999", "x';drop table", "a".repeat(65), "tx\ncd", "código", 42]) {
      const res = await w.admin("PATCH", `/products/${created.id}`, { expectedVersion: version, taxCode: bad });
      assert.equal(res.status, 400, `refuses ${JSON.stringify(bad)}`);
      assert.deepEqual(res.json.userErrors[0].field, ["taxCode"]);
    }
    assert.equal((await w.admin("POST", "/products", { title: "Bad", handle: "bad-code", taxCode: "no spaces" })).status, 400);
    assert.equal((await read()).taxCode, null, "a refused update changes nothing");
  });

  test("the database refuses a code outside the allowed characters", async () => {
    await assert.rejects(setCode("bad code"), (e: Error) => /cm__products_tax_code_ck/.test(String(e.cause)));
  });

  test("checkout keeps the code on the line and sends it as product_data.tax_code, and omits it when the product has none", async () => {
    await setCode("txcd_99999999");
    const coded = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }]);
    assert.equal(coded.session.params.line_items![0].price_data!.product_data!.tax_code, "txcd_99999999");
    assert.equal((coded.checkout.lines as { taxCode?: string }[])[0].taxCode, "txcd_99999999");
    await setCode(null);
    const plain = await beginCheckout(w.app, w.shop, w.stripe, [{ variant: w.shop.B, quantity: 1 }]);
    assert.equal("tax_code" in plain.session.params.line_items![0].price_data!.product_data!, false);
    assert.equal("taxCode" in (plain.checkout.lines as object[])[0], false);
  });

  test("a draft order's tax quote carries the code, and none without it", async () => {
    await setCode("txcd_20030000");
    await w.ok("POST", "/draft-orders", { email: "d@example.com", lines: [{ variantId: w.shop.B.id, quantity: 2 }], shippingAddress: ADDRESS }, 201);
    assert.equal(lastTaxLines()[0].tax_code, "txcd_20030000");
    await setCode(null);
    await w.ok("POST", "/draft-orders", { email: "d@example.com", lines: [{ variantId: w.shop.B.id, quantity: 3 }], shippingAddress: ADDRESS }, 201);
    assert.equal("tax_code" in lastTaxLines()[0], false);
  });

  for (const staged of [false, true]) test(`${staged ? "a staged" : "a direct"} order edit quotes the added line with its product's code`, async () => {
    const { orgId, A, B } = w.shop;
    await setCode(null);
    const order = await w.place([{ variant: B, quantity: 1 }], { tax: 130 });
    await setCode("txcd_35010000");
    const before = w.stripe.taxCalls.length;
    await withOrg(orgId, async () => {
      if (!staged) return editOrder(w.db, w.stripe, orgId, order.id, { by: "admin", note: null, ops: [{ op: "add", variantId: A.id, quantity: 1 }] }, new Date());
      const { calculatedOrder } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "admin" }, 201);
      await w.ok("POST", `/edit-sessions/${calculatedOrder.id}/variants`, { variantId: A.id, quantity: 1 }, 201);
    });
    assert.ok(w.stripe.taxCalls.length > before, "the edit asked Stripe Tax");
    assert.deepEqual(lastTaxLines().map((l) => l.tax_code), ["txcd_35010000"]);
    await setCode(null);
  });
});
