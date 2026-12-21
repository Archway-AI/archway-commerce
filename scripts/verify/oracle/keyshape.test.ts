import { createHash } from "node:crypto";
// pnpm verify fast: needs no database
// The keep-list judges a value by its KEY and its SHAPE together (PR #91 round 2 review). Each describe is one item of the round 3 fixes.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { scratchBase } from "./paths.ts";
import { ANONYMIZER_VERSION, anonymizeExport, anonymizeMain, reportScan, verifyFixtures, type ExportFile } from "./anonymize.ts";
import { reportTails } from "./cli.ts";
import { filterKey, metafieldRow } from "./part.ts";
import { normalizeValue } from "../../../src/content/values.ts";

type J = Record<string, any>;
const SALT = Buffer.alloc(32, 9);
const run = (records: J[]) => anonymizeExport([{ name: "bulk.jsonl", format: "jsonl", records }] as ExportFile[], { salt: SALT });
const out = (records: J[]) => run(records).files[0].records as J[];

describe("1. dates only under date-named keys; nothing kept inside properties, attributes, receipts or personal metafields", () => {
  test("a child's birthday in customAttributes, properties, a customer metafield or childDob is tokenized", () => {
    const r = out([
      { id: "gid://shopify/Order/1", name: "#1", createdAt: "2025-01-01T00:00:00Z", childDob: "2019-03-14", customAttributes: [{ key: "Child birthday", value: "2019-04-17" }] },
      { id: "gid://shopify/LineItem/2", __parentId: "gid://shopify/Order/1", customAttributes: [{ key: "Child birthday", value: "2019-04-18" }] },
      { admin_graphql_api_id: "gid://shopify/Order/3", id: 3, name: "#3", created_at: "2025-01-02T00:00:00Z", line_items: [{ properties: [{ name: "Child birthday", value: "2018-09-23" }] }] },
      { id: "gid://shopify/Metafield/4", __parentId: "gid://shopify/Customer/5", namespace: "kids", key: "child_birthday", type: "date", value: "2017-12-02" },
      { id: "gid://shopify/Customer/5", email: "a@b.example" },
    ]);
    const text = JSON.stringify(r);
    for (const d of ["2019-03-14", "2019-04-17", "2019-04-18", "2018-09-23", "2017-12-02"]) assert.ok(!text.includes(d), d);
    assert.equal(r[0].createdAt, "2025-01-01T00:00:00Z");
    assert.equal(r[2].created_at, "2025-01-02T00:00:00Z");
  });
  test("anything kept inside customAttributes, properties, note_attributes, receipt or a personal metafield value fails the run", () => {
    const r = run([{ id: "gid://shopify/Order/1", name: "#1", customAttributes: [{ key: "qty", value: "12.50" }, { key: "gift", value: true }],
      note_attributes: [{ name: "n", value: "2025-01-01" }], receipt: { amount: "1.00", paid: true, id: 77 } }]);
    assert.deepEqual(r.forbiddenKept, []);
    for (const [path, s] of Object.entries(r.coverage)) if (/customAttributes|note_attributes|receipt/.test(path)) assert.equal(s.kept, 0, path);
  });
});

describe("2. numbers, ids and decimals only under keys that name them; receipts opaque; unknown object keys tokenized", () => {
  const record = () => ({
    id: "gid://shopify/Customer/1", email: "a@b.example", mobile: 4155550188, tel: 2025550123, contact: 3125550144, postal: 902101234, postcode: 100011234,
    lastFour: 7351, account: "98765432101", userId: "4155550199", callback: "555.0143", inventoryQuantity: 3,
    paymentDetails: { expirationMonth: 7, expirationYear: 2031 }, receipt: { exp_month: 9, exp_year: 2032, nested: { a: 1 } }, "Emma Quillfeather's key": "yes",
    lineItems: [{ id: 5, quantity: 2, price: "12.50", amount: "3.00" }], owner_id: 207119551, checkout_id: 901414060,
  });
  test("phone-like numbers, account and userId digits, card expiry and a decimal phone are tokenized; quantities, prices and ids stay", () => {
    const [r] = out([record()]);
    const text = JSON.stringify(r);
    for (const v of ["4155550188", "2025550123", "3125550144", "902101234", "100011234", "7351", "98765432101", "4155550199", "555.0143"]) assert.ok(!text.includes(v), v);
    for (const k of ["mobile", "tel", "contact", "postal", "postcode", "lastFour", "account", "userId", "callback"]) assert.equal(k in r, false, `${k} is not a Shopify field name`);
    assert.equal(r.inventoryQuantity, 3);
    assert.deepEqual(r.lineItems[0], { id: 5, quantity: 2, price: "12.50", amount: "3.00" });
    assert.equal(r.owner_id, 207119551);
    assert.equal(r.checkout_id, 901414060);
    assert.doesNotMatch(JSON.stringify(r), /2031|2032|"exp_month"|expirationMonth"?:7/);
  });
  test("a receipt is one opaque token, whole", () => {
    const [r] = out([record()]);
    assert.match(r.receipt, /^[A-Z]{2,7}_[0-9a-f]{16}$/);
  });
  test("an object key that is not a Shopify field name is tokenized, and its value with it", () => {
    const [r] = out([record()]);
    assert.ok(!Object.keys(r).some((k) => /Quillfeather/.test(k)));
    assert.ok(Object.keys(r).some((k) => /^KEY_[0-9a-f]{16}$/.test(k)));
  });
});

describe("3. enum keys keep only Shopify's exact values; the oracle's report never quotes importer output", () => {
  test("a name under status, kind, type, sort_order, source_name, gateway, state or financial_status is tokenized", () => {
    const [r, rest] = out([
      { id: "gid://shopify/Order/1", name: "#1", status: "evelyn", kind: "OTTILIEQZ", type: "wilhelmina", sortOrder: "Rosalind", sourceName: "bea", gateway: "theodora",
        state: "AL", displayFinancialStatus: "ottilieqz", displayFulfillmentStatus: "MIRA" },
      { admin_graphql_api_id: "gid://shopify/Order/2", id: 2, name: "#2", financial_status: "evelyn", fulfillment_status: "zoe", sort_order: "pip", source_name: "rex" },
    ]);
    for (const k of ["status", "kind", "type", "sortOrder", "sourceName", "gateway", "state", "displayFinancialStatus", "displayFulfillmentStatus"]) assert.match(r[k], /^[A-Z]{2,7}_[0-9a-f]{16}$/, k);
    for (const k of ["financial_status", "fulfillment_status", "sort_order", "source_name"]) assert.match(rest[k], /^[A-Z]{2,7}_[0-9a-f]{16}$/, k);
  });
  test("Shopify's own values stay, in GraphQL and REST case", () => {
    const [r, tx, rest, p, m] = out([
      { id: "gid://shopify/Order/1", name: "#1", displayFinancialStatus: "PARTIALLY_REFUNDED", displayFulfillmentStatus: "FULFILLED", sourceName: "web" },
      { id: "gid://shopify/OrderTransaction/2", __parentId: "gid://shopify/Order/1", kind: "SALE", status: "SUCCESS", gateway: "shopify_payments" },
      { admin_graphql_api_id: "gid://shopify/Order/3", id: 3, name: "#3", financial_status: "paid", fulfillment_status: "fulfilled", transactions: [{ kind: "sale", status: "success", gateway: "manual" }] },
      { id: "gid://shopify/Product/4", status: "ACTIVE", handle: "h", title: "T" },
      { id: "gid://shopify/Metafield/5", __parentId: "gid://shopify/Product/4", namespace: "custom", key: "k", type: "single_line_text_field", value: "v" },
    ]);
    assert.deepEqual([r.displayFinancialStatus, r.displayFulfillmentStatus, r.sourceName], ["PARTIALLY_REFUNDED", "FULFILLED", "web"]);
    assert.deepEqual([tx.kind, tx.status, tx.gateway], ["SALE", "SUCCESS", "shopify_payments"]);
    assert.deepEqual([rest.financial_status, rest.fulfillment_status, rest.transactions[0].kind, rest.transactions[0].gateway], ["paid", "fulfilled", "sale", "manual"]);
    assert.equal(p.status, "ACTIVE");
    assert.equal(m.type, "single_line_text_field");
  });
  test("the oracle's REPORT.md carries no tail of the import log (the importer quotes the values it refuses)", () => {
    const tails = reportTails([{ suite: "oracle", name: "money: import the fixtures (scripts/import-shopify/cli.ts)", command: "", exitCode: 1, durationMs: 0, status: "fail", required: true, log: "logs/03-import.log" },
      { suite: "oracle", name: "invariants on x", command: "", exitCode: 1, durationMs: 0, status: "fail", required: true, log: "logs/04-inv.log" }], (p) => `tail of ${p}`);
    assert.deepEqual([...tails.keys()], ["logs/04-inv.log"]);
  });
});

describe("5. the already-tokenized check never trips on enums and namespaces (kids, custom, SALE, PAID)", () => {
  test("a store whose tags are kids, custom, SALE and PAID anonymizes cleanly", () => {
    const r = run([
      { id: "gid://shopify/Customer/1", firstName: "Sale", lastName: "paid", tags: ["kids", "custom", "SALE", "PAID", "sale"], email: "x@y.example" },
      { id: "gid://shopify/Metafield/2", __parentId: "gid://shopify/Customer/1", namespace: "custom", key: "kids", type: "single_line_text_field", value: "x" },
      { id: "gid://shopify/Order/3", name: "#3", displayFinancialStatus: "PAID", tags: ["SALE"] },
      { id: "gid://shopify/OrderTransaction/4", __parentId: "gid://shopify/Order/3", kind: "SALE", status: "SUCCESS" },
      { admin_graphql_api_id: "gid://shopify/Order/5", id: 5, name: "#5", financial_status: "paid", transactions: [{ kind: "sale" }], tags: "kids, custom" },
      { id: "gid://shopify/Product/6", handle: "kids", title: "custom", tags: ["kids"] },
    ]);
    assert.deepEqual(r.leaks, {});
    assert.deepEqual(r.forbiddenKept, []);
    assert.equal(r.factsChanged, 0);
  });
  test("only email, phone and name values are collected for the check", () => {
    const r = run([{ id: "gid://shopify/Customer/1", firstName: "Wilhelmina", email: "w@x.example", phone: "+14155550100", tags: ["custom"], note: "kids" }]);
    const collected = [...r.anonymizer.tokens.collected];
    assert.ok(collected.includes("Wilhelmina") && collected.includes("w@x.example") && collected.includes("+14155550100"));
    assert.ok(!collected.includes("custom") && !collected.includes("kids"));
  });
});

describe("6. kept catalog strings are listed for a person to review", () => {
  const records = () => [
    { id: "gid://shopify/Product/1", handle: "book-for-ottoline", title: "Book for Ottoline", vendor: "Ottoline Quill" },
    { id: "gid://shopify/ProductVariant/2", __parentId: "gid://shopify/Product/1", title: "Ottoline", sku: "B-1", price: "10.00", selectedOptions: [{ name: "Child", value: "Ottoline" }] },
    { id: "gid://shopify/Customer/3", firstName: "Ottoline", email: "o@q.example" },
    { id: "gid://shopify/Order/4", name: "#4" },
    { id: "gid://shopify/LineItem/5", __parentId: "gid://shopify/Order/4", title: "Book for Ottoline", variantTitle: "Ottoline", quantity: 1 },
  ];
  test("the report lists the distinct kept catalog strings with counts, and flags those equal to a tokenized name", () => {
    const r = run(records());
    assert.equal(r.catalogReview.distinct["Book for Ottoline"], 2);
    assert.equal(r.catalogReview.distinct["Ottoline"], 3);
    assert.deepEqual(r.catalogReview.equalToAName, ["Ottoline"]);
  });
  test("--catalog-review prints the list and stops before writing anything, the salt included", () => {
    const base = mkdtempSync(join(scratchBase(), "catalog-review-"));
    const raw = join(base, "raw");
    mkdirSync(raw);
    writeFileSync(join(raw, "bulk.jsonl"), records().map((x) => JSON.stringify(x)).join("\n") + "\n");
    const p = spawnSync(process.execPath, [fileURLToPath(new URL("../cli.ts", import.meta.url)), "anonymize", "--in", raw, "--out", join(base, "anon"), "--catalog-review"], { encoding: "utf8" });
    assert.equal(p.status, 0, p.stderr);
    assert.match(p.stdout, /Book for Ottoline/);
    assert.match(p.stdout, /Ottoline.*equal to a tokenized name/);
    assert.deepEqual(readdirSync(base).sort(), ["raw"]);
    rmSync(base, { recursive: true, force: true });
  });
});

describe("round 4 P2-5: a metafield value is tokenized by its type, so the engine still accepts it", () => {
  const TYPES: [string, string][] = [
    ["date", "2024-05-01"], ["date_time", "2024-05-01T10:00:00Z"], ["url", "https://emma-qx1z.example/about"], ["json", '{"child":"Emma"}'],
    ["number_integer", "12"], ["number_decimal", "4.5"], ["boolean", "true"], ["color", "#aa00ff"], ["single_line_text_field", "For Emma"],
    ["multi_line_text_field", "Line one\nEmma"], ["rich_text_field", '{"type":"root","children":[{"type":"paragraph","children":[{"type":"text","value":"Emma"}]}]}'],
    ["money", '{"amount":"5.00","currency_code":"USD"}'], ["weight", '{"value":2.5,"unit":"kg"}'], ["rating", '{"value":4,"scale_min":1,"scale_max":5}'],
    ["link", '{"text":"Emma","url":"https://emma.example"}'], ["list.single_line_text_field", '["Emma","Bo"]'], ["list.date", '["2019-04-17"]'],
    ["product_reference", "gid://shopify/Product/1"],
  ];
  const records = (owner: "Product" | "Customer") => [
    owner === "Product" ? { id: "gid://shopify/Product/1", handle: "p", title: "P" } : { id: "gid://shopify/Customer/1", email: "e@x.example" },
    ...TYPES.map(([type, value], i) => ({ id: `gid://shopify/Metafield/${i + 10}`, __parentId: `gid://shopify/${owner}/1`, namespace: "custom", key: `k${i}`, type, value })),
  ];
  for (const owner of ["Product", "Customer"] as const) {
    test(`${owner} metafields: every output value is valid for its type, and no personal value is kept`, () => {
      const r = run(records(owner));
      const out = r.files[0].records.slice(1);
      TYPES.forEach(([type, value], i) => {
        // The importer reads metafields only on products (src/importer/bulk.ts); a customer's reference becomes a token.
        if (!(owner === "Customer" && type.endsWith("_reference"))) assert.doesNotThrow(() => normalizeValue(type, out[i].value), `${type}: ${out[i].value}`);
        assert.doesNotMatch(String(out[i].value), /Emma|qx1z|2019-04-17/, type);
        if (type === "date" || type === "date_time") assert.notEqual(out[i].value, value, `${type} is not kept`);
      });
      if (owner === "Product") for (const t of ["number_integer", "number_decimal", "boolean", "color", "money", "weight", "rating", "product_reference"]) assert.equal(out[TYPES.findIndex(([x]) => x === t)].value, TYPES.find(([x]) => x === t)![1], `${t} stays on a product`);
      else for (const t of ["number_integer", "money", "weight"]) assert.notEqual(out[TYPES.findIndex(([x]) => x === t)].value, TYPES.find(([x]) => x === t)![1], `${t} is not kept on a customer`);
      assert.deepEqual(r.leaks, {});
      assert.deepEqual(r.forbiddenKept, []);
      assert.equal(r.factsChanged, 0);
    });
  }
});

describe("round 4 P2-2 and P2-3: the catalog review flags names from personalization data, and lists kept metafields", () => {
  const records = () => [
    { id: "gid://shopify/Product/1", handle: "book", title: "Book for Qzgracelyn", vendor: "Archway Goods" },
    { id: "gid://shopify/ProductVariant/2", __parentId: "gid://shopify/Product/1", title: "Qzgracelyn", sku: "B-1", price: "10.00", selectedOptions: [{ name: "Child", value: "Qzgracelyn" }] },
    { id: "gid://shopify/Metafield/3", __parentId: "gid://shopify/Product/1", namespace: "custom", key: "edition", type: "number_integer", value: "20190403" },
    { id: "gid://shopify/Customer/4", email: "o@q.example" },
    { id: "gid://shopify/Metafield/5", __parentId: "gid://shopify/Customer/4", namespace: "custom", key: "lavinia_birthday", type: "date", value: "2019-04-03" },
    { id: "gid://shopify/Metafield/6", __parentId: "gid://shopify/Customer/4", namespace: "loyalty", key: "tier", type: "single_line_text_field", value: "gold" },
    { id: "gid://shopify/Order/7", name: "#7", note: "Wrap it for Ottilie please" },
    { id: "gid://shopify/LineItem/8", __parentId: "gid://shopify/Order/7", title: "Book for Qzgracelyn", quantity: 1, customAttributes: [{ key: "Child", value: "qzgracelyn" }] },
    { id: "gid://shopify/Product/9", handle: "ottilie-mug", title: "Mug: Ottilie", vendor: "Archway Goods" },
  ];
  test("a catalog string equal to or containing a value from properties, attributes or notes is flagged, case-insensitively", () => {
    const r = run(records());
    for (const s of ["Qzgracelyn", "Book for Qzgracelyn", "Mug: Ottilie", "ottilie-mug"]) assert.ok(r.catalogReview.flagged.includes(s), s);
    assert.ok(!r.catalogReview.flagged.includes("Archway Goods"));
  });
  test("kept metafield keys and values are listed; a customer metafield key is kept only from a closed list", () => {
    const r = run(records());
    assert.equal(r.catalogReview.metafields["custom.edition = 20190403"], 1);
    const out = r.files[0].records;
    assert.notEqual(out[4].key, "lavinia_birthday", "a customer metafield key not on the closed list is tokenized");
    assert.match(String(out[4].key), /^[A-Z]{2,7}_[0-9a-f]{16}$/);
    assert.equal(out[5].key, "tier");
    assert.ok(!Object.keys(r.catalogReview.metafields).some((k) => /lavinia/.test(k)));
    assert.deepEqual(r.leaks, {});
  });
  test("catalog difference rows never print a metafield value", () => {
    const row = metafieldRow("book", "custom.edition", "20190403", "20190404");
    assert.doesNotMatch(JSON.stringify(row), /2019040/);
    assert.doesNotMatch(filterKey("jewelry", [{ productMetafield: { namespace: "custom", key: "edition", value: "20190403" } }]), /20190403/);
  });
});

describe("round 4 P3: an unknown __typename never reaches anonymize-report.json, and the gate scans the report", () => {
  test("records and coverage paths name an unknown type as ?", () => {
    const r = run([{ id: "gid://shopify/Customer/1", __typename: "Qzbellamy", email: "a@b.example" }]);
    const text = JSON.stringify({ records: r.anonymizer.records, coverage: r.coverage });
    assert.doesNotMatch(text, /Qzbellamy/);
  });
  test("reportScan finds a raw type name or field key in a report", () => {
    const st = { kept: 0, tokenized: 1, dropped: 0 };
    const full = (records: object, coverage: object) => ({ schema: 2, anonymizerVersion: ANONYMIZER_VERSION, renumber: false, salt: "outside the output", files: 1, records, coverage, coverageComplete: true,
      catalogReview: { distinct: 0, equalToAName: 0, flagged: 0, metafields: 0, metafieldKeys: 0, metafieldNamespaces: 0, conditions: 0 }, businessFacts: { compared: 1, changed: 0 }, leakScan: { clean: true, leaks: {} } });
    assert.equal(reportScan(full({ Customer: 1 }, { "Customer.email": st, "?.note": st, "Order.lineItems[].customAttributes[].value": st })), 0);
    assert.equal(reportScan(full({ Qzbellamy: 1 }, { "Customer.qzlavinia": st })), 2);
  });
});

describe("round 5 P2-3 and P2-4: namespaces on personal records, and names held in customer metafields", () => {
  const records = () => [
    { id: "gid://shopify/Product/1", handle: "name-mug", title: "Name: Wilhelmina", vendor: "Archway Goods" },
    { id: "gid://shopify/ProductVariant/2", __parentId: "gid://shopify/Product/1", title: "Wilhelmina", sku: "M-1", price: "10.00", selectedOptions: [{ name: "Name", value: "Wilhelmina" }] },
    { id: "gid://shopify/Customer/3", email: "w@x.example" },
    { id: "gid://shopify/Metafield/4", __parentId: "gid://shopify/Customer/3", namespace: "ottoline_family", key: "tier", type: "single_line_text_field", value: "Wilhelmina" },
    { id: "gid://shopify/Metafield/5", __parentId: "gid://shopify/Customer/3", namespace: "custom", key: "tier", type: "single_line_text_field", value: "gold" },
    { id: "gid://shopify/DraftOrder/6", name: "#D6", lineItems: { nodes: [{ title: "Portrait of Rosamund", quantity: 1 }] } },
    { id: "gid://shopify/Product/7", handle: "rosamund-print", title: "Rosamund print", vendor: "Archway Goods" },
  ];
  test("a namespace on a personal record is kept only from a closed list, and every kept namespace is listed", () => {
    const r = run(records());
    const out = r.files[0].records;
    assert.match(String(out[3].namespace), /^[A-Z]{2,7}_[0-9a-f]{16}$/, "ottoline_family is tokenized");
    assert.equal(out[4].namespace, "custom");
    assert.equal(r.catalogReview.metafieldNamespaces["Customer custom"], 1);
    assert.ok(!Object.keys(r.catalogReview.metafieldNamespaces).some((k) => /ottoline/.test(k)));
  });
  test("a catalog string containing a value from a customer metafield or a personal record's text is flagged", () => {
    const r = run(records());
    for (const s of ["Wilhelmina", "Name: Wilhelmina", "Rosamund print"]) assert.ok(r.catalogReview.flagged.includes(s), s);
  });
});

describe("round 5 P2-5: anonymize-report.json travels, so it holds counts and known labels only", () => {
  test("the written report has catalog review counts, no catalog strings and no pairing with customer data", () => {
    const base = mkdtempSync(join(scratchBase(), "report-counts-"));
    const raw = join(base, "raw");
    mkdirSync(raw);
    writeFileSync(join(raw, "bulk.jsonl"), [
      { id: "gid://shopify/Product/1", handle: "name-mug", title: "Mug for Gracelyn", vendor: "Archway Goods" },
      { id: "gid://shopify/Customer/2", firstName: "Gracelyn", email: "g@x.example" },
    ].map((x) => JSON.stringify(x)).join("\n") + "\n");
    assert.equal(anonymizeMain(["--in", raw, "--out", join(base, "anon")]), 0);
    const text = readFileSync(join(base, "anon", "anonymize-report.json"), "utf8");
    assert.doesNotMatch(text, /Gracelyn|Archway Goods|name-mug/);
    const report = JSON.parse(text);
    for (const [k, v] of Object.entries(report.catalogReview)) assert.equal(typeof v, "number", k);
    assert.equal(report.catalogReview.flagged, 1);
    assert.equal(reportScan(report), 0);
    rmSync(base, { recursive: true, force: true });
  });
  test("reportScan refuses any string that is not a known label, anywhere in the report", () => {
    const ok = { schema: 2, anonymizerVersion: ANONYMIZER_VERSION, renumber: false, salt: "outside the output", files: 1, records: { Customer: 1 }, coverage: { "Customer.email": { kept: 0, tokenized: 1, dropped: 0 } },
      coverageComplete: true, catalogReview: { distinct: 0, equalToAName: 0, flagged: 0, metafields: 0, metafieldKeys: 0, metafieldNamespaces: 0, conditions: 0 }, businessFacts: { compared: 1, changed: 0 }, leakScan: { clean: true, leaks: {} } };
    assert.equal(reportScan(ok), 0);
    assert.ok(reportScan({ ...ok, catalogReview: { ...ok.catalogReview, flagged: ["Grace"] } }) > 0);
    assert.ok(reportScan({ ...ok, note: "Grace Hopper" }) > 0);
    assert.ok(reportScan({ ...ok, salt: "written outside the output: /Users/grace/raw" }) > 0);
    assert.ok(reportScan({ ...ok, coverage: { "Customer.email": { kept: 0, tokenized: 1, dropped: 0, who: "Grace" } } }) > 0);
  });
});

describe("round 5 P3s", () => {
  test("a catalog list.number_integer with JSON numbers stays as it is, and facts are compared by path, not position", () => {
    const r = run([
      { id: "gid://shopify/Product/1", handle: "p", title: "P" },
      { id: "gid://shopify/Metafield/2", __parentId: "gid://shopify/Product/1", namespace: "custom", key: "sizes", type: "list.number_integer", value: "[1,2]" },
      { id: "gid://shopify/Order/3", name: "#3", totalPriceSet: { shopMoney: { amount: "1.00" } } },
    ]);
    assert.equal(r.files[0].records[1].value, "[1,2]");
    assert.equal(r.factsChanged, 0);
    assert.deepEqual(r.leaks, {});
  });
  test("Customer.lastOrder.name is the order's name, not a person's: no leak is reported for the order", () => {
    const r = run([
      { id: "gid://shopify/Customer/1", email: "a@b.example", lastOrder: { id: "gid://shopify/Order/2", name: "#10234" } },
      { id: "gid://shopify/Order/2", name: "#10234" },
    ]);
    assert.deepEqual(r.leaks, {});
    assert.equal((r.files[0].records[0].lastOrder as { name: string }).name, "#10234");
  });
  test("a record with an unknown __typename is tokenized whole, ids, dates and amounts included", () => {
    const r = run([{ __typename: "Qzwidget", id: "gid://shopify/Widget/1", amount: "4155550199", createdAt: "2025-01-01T00:00:00Z" }]);
    const out = r.files[0].records[0];
    assert.doesNotMatch(JSON.stringify(out), /4155550199|2025-01-01|Widget\/1/);
  });
  test("a metafield type and a timezone are kept only from closed lists", () => {
    const r = run([
      { id: "gid://shopify/Product/1", handle: "p", title: "P" },
      { id: "gid://shopify/Metafield/2", __parentId: "gid://shopify/Product/1", namespace: "custom", key: "k", type: "qzlavinia", value: "x" },
      { id: "gid://shopify/Shop/1", __typename: "Shop", ianaTimezone: "Qzlavinia/Home" },
      { id: "gid://shopify/Shop/2", __typename: "Shop", ianaTimezone: "America/New_York" },
    ]);
    const out = r.files[0].records;
    assert.notEqual(out[1].type, "qzlavinia");
    assert.notEqual(out[2].ianaTimezone, "Qzlavinia/Home");
    assert.equal(out[3].ianaTimezone, "America/New_York");
  });
  test("a missing --salt-file is refused with a message, not a stack trace; a .DS_Store in the fixtures is refused by the gate", () => {
    const base = mkdtempSync(join(scratchBase(), "p3-"));
    mkdirSync(join(base, "raw"));
    writeFileSync(join(base, "raw", "bulk.jsonl"), JSON.stringify({ id: "gid://shopify/Product/1", handle: "p", title: "P" }) + "\n");
    const p = spawnSync(process.execPath, [fileURLToPath(new URL("../cli.ts", import.meta.url)), "anonymize", "--in", join(base, "raw"), "--out", join(base, "anon"), "--salt-file", join(base, "nope.key")], { encoding: "utf8" });
    assert.equal(p.status, 2);
    assert.doesNotMatch(p.stderr, /\n\s+at /);
    assert.equal(anonymizeMain(["--in", join(base, "raw"), "--out", join(base, "anon")]), 0);
    writeFileSync(join(base, "anon", ".DS_Store"), Buffer.concat([Buffer.from([0, 0, 0, 1, 0x42, 0x75, 0x64, 0x31]), Buffer.alloc(8)]));
    assert.equal(verifyFixtures(join(base, "anon")).ok, false, "round 7: any .DS_Store in the fixtures is refused");
    rmSync(base, { recursive: true, force: true });
  });
});

describe("round 6 P2-1: a TAG or metafield rule condition is tokenized like the tag or the value, even when it equals a catalog string", () => {
  const records = () => [
    { id: "gid://shopify/Product/1", handle: "mug", title: "Mug", productType: "Mugs", vendor: "Archway Goods", tags: ["Blue", "Mugs", "Red"] },
    { id: "gid://shopify/ProductVariant/2", __parentId: "gid://shopify/Product/1", title: "Blue", sku: "M-1", price: "10.00", selectedOptions: [{ name: "Color", value: "Blue" }] },
    { id: "gid://shopify/Metafield/3", __parentId: "gid://shopify/Product/1", namespace: "custom", key: "glaze", type: "single_line_text_field", value: "Mugs" },
    { id: "gid://shopify/Collection/4", handle: "tagged", title: "Tagged", ruleSet: { appliedDisjunctively: true, rules: [
      { column: "TAG", relation: "EQUALS", condition: "Blue" },
      { column: "TAG", relation: "EQUALS", condition: "Mugs" },
      { column: "TAG", relation: "EQUALS", condition: "Red" },
      { column: "PRODUCT_METAFIELD_DEFINITION", relation: "EQUALS", condition: "Mugs" },
      { column: "TYPE", relation: "EQUALS", condition: "Mugs" },
    ] } },
  ];
  test("each TAG condition is the token of its tag; the metafield condition is the token of the value; TYPE stays", () => {
    const out = run(records()).files[0].records;
    const tags = out[0].tags as string[];
    const rules = (out[3].ruleSet as { rules: { condition: string }[] }).rules;
    assert.deepEqual(rules.slice(0, 3).map((r) => r.condition), tags);
    assert.ok(!tags.includes("Blue") && !tags.includes("Mugs"));
    assert.equal(rules[3].condition, out[2].value);
    assert.notEqual(rules[3].condition, "Mugs");
    assert.equal(rules[4].condition, "Mugs");
  });
});

describe("round 6 P2-2: the report's catalogReview holds only the known keys", () => {
  test("a name as a catalogReview key is refused", () => {
    const ok = { schema: 2, anonymizerVersion: ANONYMIZER_VERSION, renumber: false, salt: "outside the output", files: 1, records: { Customer: 1 }, coverage: {},
      coverageComplete: true, catalogReview: { distinct: 0, equalToAName: 0, flagged: 0, metafields: 0, metafieldKeys: 0, metafieldNamespaces: 0, conditions: 0 }, businessFacts: { compared: 1, changed: 0 }, leakScan: { clean: true, leaks: {} } };
    assert.equal(reportScan(ok), 0);
    assert.ok(reportScan({ ...ok, catalogReview: { ...ok.catalogReview, Ottoline: 1 } }) > 0);
  });
});

describe("round 6 P3s", () => {
  test("a numeric rule condition is kept only as a plain price, weight or stock number, and listed in the review", () => {
    const rules = ["20", "200.50", "5551239876", "20180704", "07700900123"].map((condition) => ({ column: "VARIANT_PRICE", relation: "GREATER_THAN", condition }));
    const r = run([{ id: "gid://shopify/Product/1", handle: "p", title: "P" }, { id: "gid://shopify/Collection/2", handle: "c", title: "C", ruleSet: { appliedDisjunctively: true, rules } }]);
    const kept = (r.files[0].records[1].ruleSet as { rules: { condition: string }[] }).rules.map((x) => x.condition);
    assert.deepEqual(kept.slice(0, 2), ["20", "200.50"]);
    for (const v of kept.slice(2)) assert.doesNotMatch(v, /^\d+$/);
    assert.deepEqual(Object.keys(r.catalogReview.conditions).sort(), ["VARIANT_PRICE GREATER_THAN 20", "VARIANT_PRICE GREATER_THAN 200.50"]);
  });
  test("a name in a script without spaces, or of two letters, is flagged inside a catalog string", () => {
    const r = run([
      { id: "gid://shopify/Customer/1", firstName: "王小明", lastName: "Li", email: "a@b.example" },
      { id: "gid://shopify/Product/2", handle: "book", title: "王小明的书", vendor: "Archway Goods" },
      { id: "gid://shopify/Product/3", handle: "li-mug", title: "Mug for Li", vendor: "Archway Goods" },
    ]);
    assert.ok(r.catalogReview.flagged.includes("王小明的书"));
    assert.ok(r.catalogReview.flagged.includes("Mug for Li"));
  });
  test("a count key keeps a number of at most 6 digits, and not on a customer", () => {
    const out = run([
      { id: "gid://shopify/Customer/1", email: "a@b.example", position: 4155550111, numberOfOrders: "3" },
      { id: "gid://shopify/Product/2", handle: "p", title: "P", position: 4155550112 },
      { id: "gid://shopify/ProductVariant/3", __parentId: "gid://shopify/Product/2", position: 2, inventoryQuantity: 12 },
    ]).files[0].records;
    assert.notEqual(out[0].position, 4155550111);
    assert.equal(out[0].numberOfOrders, "3");
    assert.notEqual(out[1].position, 4155550112);
    assert.equal(out[2].position, 2);
    assert.equal(out[2].inventoryQuantity, 12);
  });
});

describe("round 7 (final narrow check)", () => {
  test("a two-character CJK name, from a customer or a note, is flagged inside a longer catalog string", () => {
    const r = run([
      { id: "gid://shopify/Customer/1", firstName: "王芳", lastName: "Zhou", email: "a@b.example" },
      { id: "gid://shopify/Order/2", name: "#2", note: "李娜" },
      { id: "gid://shopify/Product/3", handle: "cup", title: "王芳的杯子", vendor: "Archway Goods" },
      { id: "gid://shopify/Product/4", handle: "cup-2", title: "李娜的杯子", vendor: "Archway Goods" },
    ]);
    assert.ok(r.catalogReview.flagged.includes("王芳的杯子"));
    assert.ok(r.catalogReview.flagged.includes("李娜的杯子"));
  });
  test("the gate refuses any .DS_Store in the anonymized directory, a Finder header included", () => {
    const base = mkdtempSync(join(scratchBase(), "ds7-"));
    mkdirSync(join(base, "raw"));
    writeFileSync(join(base, "raw", "bulk.jsonl"), JSON.stringify({ id: "gid://shopify/Product/1", handle: "p", title: "P" }) + "\n");
    writeFileSync(join(base, "raw", ".DS_Store"), "x");
    assert.equal(anonymizeMain(["--in", join(base, "raw"), "--out", join(base, "anon")]), 0, "a .DS_Store in the raw export is still ignored");
    assert.equal(verifyFixtures(join(base, "anon")).ok, true);
    writeFileSync(join(base, "anon", ".DS_Store"), Buffer.concat([Buffer.from([0, 0, 0, 1, 0x42, 0x75, 0x64, 0x31]), Buffer.from(JSON.stringify({ email: "real@x.example" }) + "\n")]));
    const v = verifyFixtures(join(base, "anon"));
    assert.equal(v.ok, false);
    assert.match(v.ok ? "" : v.reason, /delete it/);
    rmSync(base, { recursive: true, force: true });
  });
  test("a TITLE, VENDOR or TYPE rule condition matches a catalog value case-insensitively, as the engine does", () => {
    const out = run([
      { id: "gid://shopify/Product/1", handle: "story-mug", title: "Story Mug", vendor: "Archway Goods", productType: "Mugs" },
      { id: "gid://shopify/Collection/2", handle: "c", title: "C", ruleSet: { appliedDisjunctively: true, rules: [
        { column: "TITLE", relation: "EQUALS", condition: "story mug" }, { column: "VENDOR", relation: "EQUALS", condition: "ARCHWAY GOODS" }, { column: "TYPE", relation: "NOT_EQUALS", condition: "mugs" },
      ] } },
    ]).files[0].records;
    assert.deepEqual((out[1].ruleSet as { rules: { condition: string }[] }).rules.map((x) => x.condition), ["story mug", "ARCHWAY GOODS", "mugs"]);
  });
  test("a count of 7 digits is kept; inventoryQuantity is kept at any size and the facts check sees it", () => {
    const r = run([
      { id: "gid://shopify/Product/1", handle: "p", title: "P" },
      { id: "gid://shopify/ProductVariant/2", __parentId: "gid://shopify/Product/1", sku: "S", price: "1.00", inventoryQuantity: 100000000, position: 1234567 },
      { id: "gid://shopify/InventoryLevel/3", quantities: [{ name: "on_hand", quantity: "1000000" }] },
    ]);
    const out = r.files[0].records;
    assert.equal(out[1].inventoryQuantity, 100000000);
    assert.equal(out[1].position, 1234567);
    assert.equal((out[2].quantities as { quantity: string }[])[0].quantity, "1000000");
    assert.equal(r.factsChanged, 0);
    assert.ok(r.anonymizer.coverage["ProductVariant.inventoryQuantity"]?.kept === 1);
  });
  test("the report's counts are integers 0..1e6, and catalogReview has all seven keys", () => {
    const review = { distinct: 0, equalToAName: 0, flagged: 0, metafields: 0, metafieldKeys: 0, metafieldNamespaces: 0, conditions: 0 };
    const ok = { schema: 2, anonymizerVersion: ANONYMIZER_VERSION, renumber: false, salt: "outside the output", files: 1, records: { Customer: 1 }, coverage: { "Customer.email": { kept: 0, tokenized: 1, dropped: 0 } },
      coverageComplete: true, catalogReview: review, businessFacts: { compared: 1, changed: 0 }, leakScan: { clean: true, leaks: {} } };
    assert.equal(reportScan(ok), 0);
    for (const bad of [-1, 1.5, 4155551234]) {
      assert.ok(reportScan({ ...ok, catalogReview: { ...review, flagged: bad } }) > 0, `review ${bad}`);
      assert.ok(reportScan({ ...ok, records: { Customer: bad } }) > 0, `records ${bad}`);
      assert.ok(reportScan({ ...ok, coverage: { "Customer.email": { kept: bad, tokenized: 1, dropped: 0 } } }) > 0, `coverage ${bad}`);
      assert.ok(reportScan({ ...ok, files: bad }) > 0, `files ${bad}`);
    }
    assert.ok(reportScan({ ...ok, catalogReview: {} }) > 0);
    assert.ok(reportScan({ ...ok, catalogReview: { distinct: 0 } }) > 0);
  });
});

describe("round 8", () => {
  const REQUIRED = ["schema", "anonymizerVersion", "renumber", "salt", "files", "records", "coverage", "coverageComplete", "catalogReview", "businessFacts", "leakScan"];
  for (const key of REQUIRED) {
    test(`the gate refuses a report without ${key}, even with its hash recomputed`, () => {
      const base = mkdtempSync(join(scratchBase(), "req-"));
      mkdirSync(join(base, "raw"));
      writeFileSync(join(base, "raw", "bulk.jsonl"), JSON.stringify({ id: "gid://shopify/Product/1", handle: "p", title: "P" }) + "\n");
      assert.equal(anonymizeMain(["--in", join(base, "raw"), "--out", join(base, "anon")]), 0);
      const dir = join(base, "anon");
      const report = JSON.parse(readFileSync(join(dir, "anonymize-report.json"), "utf8"));
      assert.ok(key in report, `the anonymizer writes ${key}`);
      delete report[key];
      const text = JSON.stringify(report);
      writeFileSync(join(dir, "anonymize-report.json"), text);
      const m = JSON.parse(readFileSync(join(dir, "MANIFEST.json"), "utf8"));
      m.report.sha256 = createHash("sha256").update(text).digest("hex");
      writeFileSync(join(dir, "MANIFEST.json"), JSON.stringify(m));
      assert.equal(verifyFixtures(dir).ok, false);
      rmSync(base, { recursive: true, force: true });
    });
  }
  test("inventoryQuantity is a stock count only on a variant or inventory record: a customer's is tokenized; a nested variant without __typename keeps it", () => {
    const out = run([
      { id: "gid://shopify/Customer/1", email: "a@b.example", inventoryQuantity: 612345678 },
      { id: "gid://shopify/Product/2", handle: "p", title: "P", variants: { nodes: [{ sku: "S", price: "1.00", inventoryQuantity: 1000000 }, { sku: "T", price: "1.00", inventoryQuantity: -3 }] } },
      { id: "gid://shopify/ProductVariant/3", __parentId: "gid://shopify/Product/2", sku: "U", price: "1.00", inventoryQuantity: 1000000 },
    ]).files[0].records;
    assert.notEqual(out[0].inventoryQuantity, 612345678);
    const nodes = (out[1].variants as { nodes: { inventoryQuantity: number }[] }).nodes;
    assert.equal(nodes[0].inventoryQuantity, 1000000);
    assert.equal(nodes[1].inventoryQuantity, -3);
    assert.equal(out[2].inventoryQuantity, 1000000);
  });
  test("a negative count is kept only as an inventoryQuantity", () => {
    const out = run([
      { id: "gid://shopify/Product/1", handle: "p", title: "P" },
      { id: "gid://shopify/ProductVariant/2", __parentId: "gid://shopify/Product/1", sku: "S", price: "1.00", position: -4155550, inventoryQuantity: -2 },
    ]).files[0].records;
    assert.notEqual(out[1].position, -4155550);
    assert.equal(out[1].inventoryQuantity, -2);
  });
});

describe("round 9: stock quantities on inventory levels", () => {
  test("a negative on_hand on an inventory level stays a number", () => {
    const out = run([{ id: "gid://shopify/InventoryLevel/1", __parentId: "gid://shopify/InventoryItem/2", quantities: [{ name: "on_hand", quantity: -2 }, { name: "committed", quantity: "-1" }] }]).files[0].records;
    assert.deepEqual((out[0].quantities as { quantity: unknown }[]).map((q) => q.quantity), [-2, "-1"]);
  });
  test("an available of 100000000 on an inventory level stays a number", () => {
    const out = run([{ id: "gid://shopify/InventoryLevel/1", __parentId: "gid://shopify/InventoryItem/2", quantities: [{ name: "available", quantity: 100000000 }] }]).files[0].records;
    assert.equal((out[0].quantities as { quantity: unknown }[])[0].quantity, 100000000);
  });
  test("a level nested in an inventory item keeps its stock too", () => {
    const out = run([{ id: "gid://shopify/InventoryItem/2", sku: "S", inventoryLevels: { nodes: [{ quantities: [{ name: "on_hand", quantity: -2 }, { name: "available", quantity: 100000000 }] }] } }]).files[0].records;
    const q = (out[0].inventoryLevels as { nodes: { quantities: { quantity: unknown }[] }[] }).nodes[0].quantities.map((x) => x.quantity);
    assert.deepEqual(q, [-2, 100000000]);
  });
  test("order, line-item and customer counts stay unsigned and at most 7 digits", () => {
    const out = run([
      { id: "gid://shopify/Order/1", name: "#1", lineItems: { nodes: [{ title: "x", quantity: -2 }, { title: "y", quantity: 100000000 }, { title: "z", quantity: 3 }] } },
      { id: "gid://shopify/Customer/2", email: "a@b.example", numberOfOrders: "-1", ordersCount: 100000000 },
    ]).files[0].records;
    const q = (out[0].lineItems as { nodes: { quantity: unknown }[] }).nodes.map((x) => x.quantity);
    assert.notEqual(q[0], -2);
    assert.notEqual(q[1], 100000000);
    assert.equal(q[2], 3);
    assert.notEqual(out[1].numberOfOrders, "-1");
    assert.notEqual(out[1].ordersCount, 100000000);
  });
});
