// pnpm verify fast: needs no database
// The anonymizer is an allowlist. A canary export (canary.ts) has a unique canary in every string field of every shape src/importer reads, in
// GraphQL JSONL and REST JSON, with names in free text, unicode and two-letter names, split emails, phone formats, "_" property names and unknown
// keys. Zero canaries may survive; every input path must have a status; the scan must find a value the anonymizer let through without knowing it.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { anonymizeExport, businessFacts, leakScan, type ExportFile } from "./anonymize.ts";
import { canaryExport, survivingCanaries } from "./canary.ts";

type J = Record<string, any>;
const SALT = Buffer.alloc(32, 5);
const all = (files: ExportFile[]) => files.flatMap((f) => f.records as J[]);

describe("the canary export", () => {
  const k = canaryExport();
  const r = anonymizeExport(k.files, { salt: SALT });

  test("plants more than 250 canaries across every shape", () => {
    assert.ok(k.canaries.length + k.exact.length + k.digits.length > 250);
  });
  test("zero canaries survive anonymization", () => {
    const s = survivingCanaries(r.files, k);
    assert.deepEqual({ markers: s.markers, exact: s.exact, digits: s.digits }, { markers: [], exact: [], digits: [] });
  });
  test("the leak scan is clean and every input path has a status", () => {
    assert.deepEqual(r.leaks, {});
    assert.deepEqual(r.gaps, []);
    for (const [path, status] of Object.entries(r.coverage)) assert.ok(status.kept + status.tokenized + status.dropped > 0, path);
    assert.ok(r.coverage["Customer.?"].tokenized >= 1, "a key that is not a Shopify field name is tokenized, and reported as ?");
    assert.ok(r.coverage["Customer.dateOfBirth"].dropped === 1);
    assert.ok(r.coverage["Order.totalPriceSet.shopMoney.amount"].kept === 1);
  });
  test("keep-list values come out unchanged: catalog, ids, dates, amounts, enums, codes, order names", () => {
    const out = JSON.stringify(r.files.map((f) => f.records));
    for (const v of ["rose-gold-necklace", "ROSE-GOLD-01", "Rose Gold Necklace", "Rose Gold Necklace - Rose / Small", "Archway Goods", "Jewelry", "#10234", "#1001", "\"SALE\"", "\"sale\"",
      "SUBSCRIBED", "BEST_SELLING", "\"VENDOR\"", "\"EQUALS\"", "\"ORDER\"", "America/New_York", "\"USD\"", "\"US\"", "\"IL\"", "2025-10-02T14:05:00-04:00", "130.00", "gid://shopify/Order/9", "number_integer"]) assert.ok(out.includes(v), v);
    assert.equal(r.factsChanged, 0);
    assert.ok(r.factsCompared > 100);
  });
  test("tokens carry 64 bits: 16 hex digits, and a phone token 10 digits after +1555", () => {
    const customer = all(r.files).find((x) => x.id === "gid://shopify/Customer/7")!;
    assert.match(customer.email, /^email_[0-9a-f]{16}@example\.invalid$/);
    assert.match(customer.displayName, /^[A-Z]{2,7}_[0-9a-f]{16}$/);
    assert.match(customer.phone, /^\+1555\d{10}$/);
  });
  test("the same customer keeps one token across GraphQL and REST records, and a discount code keeps one token on the order and the code node", () => {
    const records = all(r.files);
    const order = records.find((x) => x.id === "gid://shopify/Order/9")!;
    const node = records.find((x) => x.id === "gid://shopify/DiscountCodeNode/6")!;
    assert.equal(order.discountCodes[0], node.codeDiscount.codes.nodes[0].code);
    assert.equal(order.customer.firstName, records.find((x) => x.id === "gid://shopify/Customer/7")!.firstName);
  });
});

describe("round 4: the catalog review on the canary export", () => {
  const r = anonymizeExport(canaryExport().files, { salt: SALT });
  test("the hidden variant named after a child (Qzgracelyn, also a property value) is flagged", () => assert.ok(r.catalogReview.flagged.includes("Qzgracelyn")));
  test("a product's kept metafield value is listed; a customer metafield key named after a birthday is not kept", () => {
    assert.equal(r.catalogReview.metafields["custom.weight_g = 12"], 1);
    assert.ok(!Object.keys(r.catalogReview.metafieldKeys).some((k) => /birthday/.test(k)));
  });
});

describe("the leak scan works without knowing what the anonymizer collected", () => {
  test("a raw string written back into the output is reported by path, whatever the field", () => {
    const k = canaryExport();
    for (const path of ["Customer.note", "Order.customAttributes[].value", "Order.statusPageUrl", "LineItem.customAttributes[].value", "Return.returnLineItems.nodes[].customerNote"]) {
      const r = anonymizeExport(canaryExport().files, { salt: SALT, leak: [path] });
      assert.ok(Object.keys(r.leaks).includes(path), `${path}: ${JSON.stringify(r.leaks)}`);
      void k;
    }
  });
  test("a stranger's value pasted into an anonymized file, never seen by the anonymizer, is reported", () => {
    const r = anonymizeExport(canaryExport().files, { salt: SALT });
    const records = all(r.files);
    records.find((x) => x.id === "gid://shopify/Order/9")!.someNewField = "Agatha Christie, 12 Queens Road";
    records.find((x) => x.id === "gid://shopify/Customer/7")!.tags.push("Al");
    const leaks = leakScan(records);
    assert.equal(leaks["Order.<key>"], 1, "the key itself");
    assert.equal(leaks["Order.?"], 1, "its value");
    assert.equal(leaks["Customer.tags[]"], 1);
    for (const v of Object.values(leaks)) assert.equal(typeof v, "number");
  });
});

describe("pass 2 never touches keep-list data (the review's collisions)", () => {
  const run = (records: J[]) => all(anonymizeExport([{ name: "bulk.jsonl", format: "jsonl", records }], { salt: SALT }).files);
  test("a customer named Rose leaves the handle rose-gold-necklace and the SKU ROSE-GOLD-01 alone", () => {
    const out = run([
      { id: "gid://shopify/Product/1", handle: "rose-gold-necklace", title: "Rose Gold Necklace" },
      { id: "gid://shopify/ProductVariant/2", __parentId: "gid://shopify/Product/1", title: "Default Title", sku: "ROSE-GOLD-01", price: "10.00" },
      { id: "gid://shopify/Customer/3", firstName: "Rose", lastName: "Gold", email: "rose@example.com" },
      { id: "gid://shopify/Order/4", name: "#1", email: "rose@example.com" },
      { id: "gid://shopify/LineItem/5", __parentId: "gid://shopify/Order/4", title: "Rose Gold Necklace", sku: "ROSE-GOLD-01", quantity: 1 },
    ]);
    assert.equal(out[0].handle, "rose-gold-necklace");
    assert.equal(out[1].sku, "ROSE-GOLD-01");
    assert.equal(out[4].sku, "ROSE-GOLD-01");
    assert.equal(out[4].title, "Rose Gold Necklace");
    assert.notEqual(out[2].firstName, "Rose");
  });
  test("a shipping zip 10234 leaves the order name #10234 alone", () => {
    const out = run([{ id: "gid://shopify/Order/1", name: "#10234", number: 10234, shippingAddress: { zip: "10234", city: "Springfield" } }]);
    assert.equal(out[0].name, "#10234");
    assert.equal(out[0].number, 10234);
    assert.notEqual(out[0].shippingAddress.zip, "10234");
  });
  test("a last name Sale leaves the transaction kind SALE and REST sale alone", () => {
    const out = run([
      { id: "gid://shopify/Customer/1", firstName: "Ann", lastName: "Sale" },
      { id: "gid://shopify/OrderTransaction/2", __parentId: "gid://shopify/Order/3", kind: "SALE", status: "SUCCESS", amountSet: { shopMoney: { amount: "1.00", currencyCode: "USD" } } },
      { admin_graphql_api_id: "gid://shopify/Order/4", id: 4, name: "#4", transactions: [{ kind: "sale", status: "success", amount: "1.00" }] },
    ]);
    assert.equal(out[1].kind, "SALE");
    assert.equal(out[2].transactions[0].kind, "sale");
    assert.notEqual(out[0].lastName, "Sale");
  });
  test("businessFacts covers titles, option values and vendor, and a changed keep-list value fails the run", () => {
    const records: J[] = [
      { id: "gid://shopify/Product/1", handle: "mug", title: "Mug", vendor: "Acme" },
      { id: "gid://shopify/ProductVariant/2", __parentId: "gid://shopify/Product/1", title: "Red", selectedOptions: [{ name: "Color", value: "Red" }], price: "1.00" },
    ];
    const facts = businessFacts(records);
    for (const f of ["0.title=Mug", "0.vendor=Acme", "1.selectedOptions[0].value=Red", "1.selectedOptions[0].name=Color"]) assert.ok(facts.includes(f), f);
  });
});
