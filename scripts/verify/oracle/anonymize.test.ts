// pnpm verify fast: needs no database
// The anonymizer: every personal field tokenized (REST and GraphQL names), the leak scan catching an anonymizer that lets one through, the same
// token for the same value under one salt, other tokens under another, every keep-list value of the synthetic export left exactly as it was, and
// the command: salt outside the output, nothing written on a failed run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { scratchBase } from "./paths.ts";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ANONYMIZER_VERSION, anonymizeExport, businessFacts, leakScan, serialize, type ExportFile } from "./anonymize.ts";
import { synthesize } from "./synthetic.ts";
import { normalizeValue } from "../../../src/content/values.ts";

type J = Record<string, any>;
const SALT = Buffer.alloc(32, 7);
const scratch = mkdtempSync(join(scratchBase(), "oracle-anon-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));
const TOKEN = /^[A-Z]{2,7}_[0-9a-f]{16}$/;

// Every value below is personal and must not survive. Fields use both Shopify's REST names (snake_case) and GraphQL names (camelCase).
const P = {
  first: "Wilhelmina", last: "Quackenbush", email: "wilhelmina.q@example.com", phone: "+1 (415) 555-0199", phone2: "+442079460958",
  street: "742 Evergreen Terrace", line2: "Flat 2, care of Wilhelmina Quackenbush", city: "Springfield", zip: "49007", company: "Quackenbush Holdings",
  note: "VIP: call before delivery", tagName: "Wilhelmina Quackenbush", ip: "198.51.100.23", ua: "Mozilla/5.0 (Macintosh) Safari/605.1.15",
  orderNote: "Please gift wrap", attr: "Grandma Rosalind", child: "Theodora", lineTitle: "Custom Mug for Theodora", giftCode: "GCSECRETCODE9876",
  refundNote: "Customer Wilhelmina returned it", returnNote: "Box was crushed", tracking: "1ZSECRET99999999", authorization: "AUTHSECRET42",
  stripeCharge: "ch_3SecretCharge777", last4: "4111", dob: "1971-07-04", meta: "secret nickname Billie", orderMeta: "From Wilhelmina with love",
  query: "utm_content=wilhelmina", gidNote: "contact wilhelmina.q@example.com or 415 555 0199",
};
const planted: string[] = [P.first, P.last, P.email, P.phone, P.street, P.line2, P.city, P.company, P.note, P.ip, P.ua, P.orderNote, P.attr, P.child,
  P.lineTitle, P.giftCode, P.refundNote, P.returnNote, P.tracking, P.authorization, P.stripeCharge, P.dob, P.meta, P.orderMeta, P.query, "0199", "+442079460958"];

function plantedExport(): ExportFile[] {
  const address = { first_name: P.first, last_name: P.last, name: `${P.first} ${P.last}`, address1: P.street, address2: P.line2, city: P.city, zip: P.zip, province_code: "IL", country_code: "US", phone: P.phone, company: P.company };
  const bulk: J[] = [
    { id: "gid://shopify/Product/1", handle: "story-mug", title: "Story Mug", status: "ACTIVE" },
    { id: "gid://shopify/ProductVariant/11", __parentId: "gid://shopify/Product/1", title: "Red", sku: "MUG-RED", price: "18.00", barcode: "0123456789012" },
    { id: "gid://shopify/Customer/7", firstName: P.first, lastName: P.last, email: P.email, phone: P.phone, note: P.note, tags: ["VIP", P.tagName], dateOfBirth: P.dob,
      defaultAddress: { firstName: P.first, lastName: P.last, address1: P.street, address2: P.line2, city: P.city, zip: P.zip, countryCodeV2: "US", company: P.company, latitude: 41.1, longitude: -87.2 },
      metafields: { nodes: [{ id: "gid://shopify/Metafield/71", namespace: "custom", key: "nickname", value: P.meta }] }, numberOfOrders: "2", amountSpent: { amount: "41.00", currencyCode: "USD" } },
    { id: "gid://shopify/Metafield/72", __parentId: "gid://shopify/Customer/7", namespace: "custom", key: "pet", value: P.meta },
    // An order in Shopify's REST shape, with every personal field the REST API has.
    { admin_graphql_api_id: "gid://shopify/Order/9", id: 9, name: "#1009", order_number: 1009, email: P.email, phone: P.phone2, note: P.orderNote, browser_ip: P.ip,
      client_details: { browser_ip: P.ip, user_agent: P.ua, accept_language: "en-US" }, customer_locale: "en-US", landing_site: `/products/story-mug?${P.query}`, referring_site: `https://ref.example/?${P.query}`,
      note_attributes: [{ name: "Gift from", value: P.attr }, { name: "_source", value: "web" }], billing_address: address, shipping_address: address, customer: { id: 7, first_name: P.first, email: P.email, default_address: address },
      total_price: "41.00", current_total_price: "41.00", currency: "USD", created_at: "2025-10-02T14:05:00-04:00",
      line_items: [
        { id: 91, title: "Story Mug", variant_title: "Red", sku: "MUG-RED", quantity: 1, price: "18.00", properties: [{ name: "Child's name", value: P.child }, { name: "Inscription", value: `For ${P.first}` }, { name: "_bundle_id", value: "bndl-1" }] },
        { id: 92, title: P.lineTitle, sku: "MUG-CUSTOM", quantity: 1, price: "23.00", properties: [] },
      ],
      refunds: [{ id: 93, note: P.refundNote, created_at: "2025-10-09T12:00:00Z", transactions: [{ amount: "5.00", authorization: P.authorization, receipt: { id: P.stripeCharge, payment_method_details: { card: { last4: P.last4 } } } }] }],
      fulfillments: [{ id: 94, tracking_number: P.tracking, tracking_numbers: [P.tracking], tracking_url: `https://track.example/${P.tracking}?n=${P.last}`, tracking_urls: [`https://track.example/${P.tracking}`] }],
      transactions: [{ id: 95, amount: "41.00", authorization: P.authorization, receipt: JSON.stringify({ charge: P.stripeCharge, card: { last4: P.last4 }, email: P.email }), payment_details: { credit_card_number: `•••• ${P.last4}`, credit_card_company: "Visa" } }],
      metafields: [{ namespace: "custom", key: "gift_message", value: P.orderMeta }],
      discount_codes: [{ code: P.first.toUpperCase(), amount: "5.00" }, { code: "SPRING15", amount: "2.00" }],
    },
    // GraphQL children of a bulk order: a line with customAttributes, a return note, a fulfillment's trackingInfo.
    { id: "gid://shopify/Order/10", name: "#1010", email: P.email, customAttributes: [{ key: "Gift note", value: P.attr }], totalPriceSet: { shopMoney: { amount: "18.00", currencyCode: "USD" } }, processedAt: "2025-10-03T10:00:00Z", currencyCode: "USD" },
    { id: "gid://shopify/LineItem/101", __parentId: "gid://shopify/Order/10", title: "Story Mug", variantTitle: "Red", name: "Story Mug - Red", sku: "MUG-RED", quantity: 1, customAttributes: [{ key: "Name on mug", value: P.child }] },
    { id: "gid://shopify/Return/102", __parentId: "gid://shopify/Order/10", note: P.returnNote, createdAt: "2025-10-04T10:00:00Z" },
    { id: "gid://shopify/Fulfillment/103", __parentId: "gid://shopify/Order/10", trackingInfo: [{ company: "UPS", number: P.tracking, url: `https://ups.example/${P.tracking}` }] },
    { id: "gid://shopify/Metafield/104", __parentId: "gid://shopify/Order/10", namespace: "custom", key: "message", value: P.orderMeta },
    { id: "gid://shopify/GiftCard/5", code: P.giftCode, lastCharacters: "9876", maskedCode: "•••• 9876", note: P.note, initialValue: { amount: "50.00", currencyCode: "USD" } },
    { id: "gid://shopify/DiscountCodeNode/6", codeDiscount: { __typename: "DiscountCodeBasic", title: "Five", codes: { nodes: [{ code: "WILHELMINA.Q" }, { code: P.first }, { code: "SPRING15" }] } } },
    // A field no rule knows: the second pass still finds the email and phone in it.
    { id: "gid://shopify/Page/1", title: "About", body: `Write to ${P.gidNote}.` },
  ];
  return [{ name: "bulk.jsonl", format: "jsonl", records: bulk }];
}

const text = (files: ExportFile[]) => JSON.stringify(files.map((f) => f.records));

describe("Shopify consent states and metafield types", () => {
  const exportOf = (records: J[]): ExportFile[] => [{ name: "bulk.jsonl", format: "jsonl", records }];

  test("keeps current and legacy SMS consent states as business facts", () => {
    const states = ["NEVER_SUBSCRIBED", "NOT_SUBSCRIBED", "PENDING", "REDACTED", "SUBSCRIBED", "UNSUBSCRIBED"];
    const records = states.map((state, i) => ({
      id: `gid://shopify/Customer/${i + 1}`,
      defaultPhoneNumber: { smsMarketingConsent: { state } },
    }));
    const result = anonymizeExport(exportOf(records), { salt: SALT });
    assert.deepEqual(result.files[0].records, records);
    assert.deepEqual(result.coverage["Customer.defaultPhoneNumber.smsMarketingConsent.state"], { kept: states.length, tokenized: 0, dropped: 0 });
    assert.equal(result.factsCompared, 2 * states.length);
    assert.equal(result.factsChanged, 0);
    assert.deepEqual(result.leaks, {});
  });

  test("keeps documented and legacy metafield types as business facts", () => {
    const types = ["dimension", "weight", "battery_energy_capacity", "product_taxonomy_value_reference", "list.product_reference", "list.volumetric_flow_rate",
      "string", "integer", "json_string"];
    const records = types.map((type, i) => ({ id: `gid://shopify/Metafield/${i + 1}`, type }));
    const result = anonymizeExport(exportOf(records), { salt: SALT });
    assert.deepEqual(result.files[0].records, records);
    assert.deepEqual(result.coverage["Metafield.type"], { kept: types.length, tokenized: 0, dropped: 0 });
    assert.equal(result.factsCompared, 2 * types.length);
    assert.equal(result.factsChanged, 0);
    assert.deepEqual(result.leaks, {});
  });

  test("legacy metafield values follow the equivalent modern privacy and value rules", () => {
    const fields = [
      ["title_tag", "string", "single_line_text_field", "Synthetic name"],
      ["rank", "integer", "number_integer", "42"],
      ["config", "json_string", "json", '{"name":"Synthetic name"}'],
    ];
    const records = [
      { id: "gid://shopify/Product/1", handle: "legacy-fields", title: "Legacy fields" },
      ...fields.map(([key, type, , value], i) => ({ id: `gid://shopify/Metafield/${i + 1}`, __parentId: "gid://shopify/Product/1", namespace: "global", key, type, value })),
    ];
    const result = anonymizeExport(exportOf(records), { salt: SALT });
    const [, text, integer, json] = result.files[0].records;
    assert.match(String(text.value), TOKEN);
    assert.equal(integer.value, "42");
    assert.match(JSON.parse(String(json.value)).anon, TOKEN);
    for (const [i, [, , modern]] of fields.entries()) assert.doesNotThrow(() => normalizeValue(modern, result.files[0].records[i + 1].value));
    assert.deepEqual(result.leaks, {});
    assert.equal(result.factsChanged, 0);
  });

  test("keeps exact Shopify metafield type names in metaobject field definitions", () => {
    const types = ["battery_energy_capacity", "antenna_gain", "list.antenna_gain"];
    const records = [{ id: "gid://shopify/MetaobjectDefinition/1", fieldDefinitions: types.map((name) => ({ type: { name } })) }];
    const result = anonymizeExport(exportOf(records), { salt: SALT });
    assert.deepEqual(result.files[0].records, records);
    assert.deepEqual(result.leaks, {});
  });

  test("tokenizes unlisted metaobject field types and flags the originals as leaks", () => {
    const types = ["list.shipping", "NUMBER_INTEGER", "synthetic field label"];
    const records = [{ id: "gid://shopify/MetaobjectDefinition/1", fieldDefinitions: types.map((name) => ({ type: { name } })) }];
    assert.deepEqual(leakScan(records), { "MetaobjectDefinition.fieldDefinitions[].type.name": types.length });
    const result = anonymizeExport(exportOf(records), { salt: SALT });
    const [definition] = result.files[0].records as J[];
    for (const field of definition.fieldDefinitions) assert.match(field.type.name, TOKEN);
    assert.deepEqual(result.leaks, {});
  });

  test("tokenizes unlisted consent states and metafield types and flags the originals as leaks", () => {
    for (const [state, type] of [["Deliver to Sample Recipient", "Sample Recipient's note"], ["ENABLED", "list.shipping"], ["ENABLED", "list.integer"], ["ENABLED", "INTEGER"]]) {
      const records = [
        { id: "gid://shopify/Customer/1", smsMarketingConsent: { state } },
        { id: "gid://shopify/Metafield/1", type },
      ];
      const result = anonymizeExport(exportOf(records), { salt: SALT });
      const [customer, metafield] = result.files[0].records as J[];
      assert.match(customer.smsMarketingConsent.state, /^TEXT_[0-9a-f]{16}$/);
      assert.match(metafield.type, /^TEXT_[0-9a-f]{16}$/);
      assert.equal(result.factsCompared, 2);
      assert.equal(result.factsChanged, 0);
      assert.deepEqual(result.leaks, {});
      assert.deepEqual(leakScan(records), { "Customer.smsMarketingConsent.state": 1, "Metafield.type": 1 });
    }
  });
});

describe("phone digits in kept metafield values", () => {
  const withMetafields = (owner: string, type: string, phone: string, ...values: string[]): ExportFile[] => {
    const ownerId = `gid://shopify/${owner}/1`;
    return [{ name: "bulk.jsonl", format: "jsonl", records: [
      { id: ownerId },
      ...values.map((value, i) => ({ id: `gid://shopify/Metafield/${i + 1}`, __parentId: ownerId, namespace: "custom", key: `rank_${i}`, type, value })),
      { id: "gid://shopify/Customer/1", phone },
    ] }];
  };

  for (const [owner, type, phone, value] of [
    ["Product", "integer", "+1 415 555 0199", "4155550199"],
    ["Collection", "integer", "+1 415 555 0199", "4155550199"],
    ["ProductVariant", "integer", "+1 (415) 555-0199", "14155550199"],
    ["Product", "number_integer", "+1 415 555 0199", "4155550199"],
  ]) {
    test(`flags matching ${owner} ${type} values`, () => {
      const result = anonymizeExport(withMetafields(owner, type, phone, value), { salt: SALT });
      assert.deepEqual(result.leaks, { "Metafield.value": 1 });
    });
  }

  test("keeps unrelated catalog integers unchanged", () => {
    const values = ["9780306406157", "42"];
    for (const type of ["integer", "number_integer"]) {
      const result = anonymizeExport(withMetafields("Product", type, "+1 415 555 0199", ...values), { salt: SALT });
      assert.deepEqual(result.leaks, {});
      assert.deepEqual(result.files[0].records.slice(1, 3).map((record) => record.value), values);
    }
  });

  test("the command writes nothing when a kept metafield matches a phone", () => {
    const raw = join(scratch, "phone-metafield-raw"), out = join(scratch, "phone-metafield-anon");
    const phone = "+1 415 555 0199", value = "4155550199";
    const [{ records }] = withMetafields("Product", "integer", phone, value);
    mkdirSync(raw);
    writeFileSync(join(raw, "bulk.jsonl"), records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    const run = spawnSync(process.execPath, [CLI, "anonymize", "--in", raw, "--out", out], { encoding: "utf8" });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /Metafield\.value: 1/);
    const output = run.stdout + run.stderr;
    assert.ok(!output.includes(phone) && !output.includes(value), "diagnostics omit both representations of the phone");
    assert.equal(existsSync(out), false);
    assert.equal(existsSync(`${out}.private`), false);
  });
});

describe("every personal field is tokenized", () => {
  const { files, leaks, coverage, gaps } = anonymizeExport(plantedExport(), { salt: SALT });
  const out = text(files);
  const records = files[0].records as J[];

  test("no planted value is left anywhere, in any case; the leak scan is clean and every path has a status", () => {
    for (const value of planted) assert.ok(!out.toLowerCase().includes(value.toLowerCase()), `planted value of length ${value.length} survived: ${value.slice(0, 3)}...`);
    assert.deepEqual(leaks, {});
    assert.deepEqual(gaps, []);
  });

  test("line-item properties and note attributes: every name and value is tokenized, a name starting with _ included", () => {
    const order = records.find((r) => r.name === "#1009")!;
    for (const p of order.line_items[0].properties) { assert.match(p.value, TOKEN); assert.match(p.name, TOKEN); }
    for (const a of order.note_attributes) assert.match(a.value, TOKEN);
    assert.match(records.find((r) => r.id === "gid://shopify/LineItem/101")!.customAttributes[0].value, TOKEN);
  });

  test("a line title found in the catalog stays; one that is not becomes a token", () => {
    const order = records.find((r) => r.name === "#1009")!;
    assert.equal(order.line_items[0].title, "Story Mug");
    assert.equal(order.line_items[0].variant_title, "Red");
    assert.match(order.line_items[1].title, TOKEN);
  });

  test("URLs are tokenized whole, path included; the birth date and coordinates are dropped; a gift card keeps a four-character suffix", () => {
    const order = records.find((r) => r.name === "#1009")!;
    assert.match(order.landing_site, /^\/URL_[0-9a-f]{16}$/);
    assert.match(order.referring_site, /^https:\/\/anon\.invalid\/URL_[0-9a-f]{16}$/);
    assert.equal(order.customer_locale, "en-US");
    assert.equal(order.client_details.accept_language, "en-US");
    const customer = records.find((r) => r.id === "gid://shopify/Customer/7")!;
    assert.equal("dateOfBirth" in customer, false);
    assert.equal("latitude" in customer.defaultAddress, false);
    assert.equal(coverage["Customer.dateOfBirth"].dropped, 1);
    for (const tag of customer.tags) assert.match(tag, TOKEN);
    const card = records.find((r) => r.id === "gid://shopify/GiftCard/5")!;
    assert.match(card.lastCharacters, /^[0-9a-f]{4}$/);
    assert.equal(card.maskedCode, `•••• ${card.lastCharacters}`);
    assert.match(card.code, /^GIFT_/);
    assert.match(order.transactions[0].receipt, TOKEN);
  });

  test("discount codes are tokenized, one token per code whatever its case, on the order and on the code node", () => {
    const codes = records.find((r) => r.id === "gid://shopify/DiscountCodeNode/6")!.codeDiscount.codes.nodes.map((n: J) => n.code);
    for (const c of codes) assert.match(c, /^CODE_[0-9A-F]{16}$/);
    const order = records.find((r) => r.name === "#1009")!;
    assert.equal(order.discount_codes[1].code, codes[2], "SPRING15 on the order and on the node");
  });

  test("ids, SKUs, barcodes, money and dates are untouched; the coverage report counts paths, never values", () => {
    assert.equal(records[1].barcode, "0123456789012");
    assert.equal(records[1].sku, "MUG-RED");
    assert.equal(records.find((r) => r.name === "#1009")!.total_price, "41.00");
    const report = JSON.stringify(coverage);
    for (const value of planted) assert.ok(!report.includes(value));
    assert.ok(coverage["Order.line_items[].properties[].value"].tokenized >= 3);
  });
});

describe("the leak scan catches an anonymizer that lets a field through", () => {
  // A field written back raw, one at a time: the scan names that field, without any rule knowing it is personal.
  const leakyPaths = [
    "Customer.firstName", "Customer.lastName", "Customer.email", "Customer.phone", "Customer.note", "Customer.tags[]", "Customer.defaultAddress.address1",
    "Customer.defaultAddress.address2", "Customer.defaultAddress.city", "Customer.defaultAddress.company", "Order.billing_address.first_name",
    "Order.shipping_address.address1", "Order.shipping_address.zip", "Order.shipping_address.phone", "Order.customer.email", "Order.browser_ip",
    "Order.client_details.browser_ip", "Order.client_details.user_agent", "Order.phone", "Order.note", "Order.landing_site",
    "Order.line_items[].properties[].value", "Order.note_attributes[].value", "Order.fulfillments[].tracking_number", "Order.transactions[].receipt",
    "Order.refunds[].transactions[].authorization", "Order.metafields[].value", "GiftCard.code", "Fulfillment.trackingInfo[].number", "Return.note", "Page.body",
  ];
  for (const path of leakyPaths) {
    test(`an anonymizer that leaks ${path} is caught by the scan`, () => {
      const { leaks } = anonymizeExport(plantedExport(), { salt: SALT, leak: [path] });
      assert.ok(Object.keys(leaks).includes(path), `${path}: ${JSON.stringify(leaks)}`);
      for (const value of Object.values(leaks)) assert.equal(typeof value, "number");
    });
  }
});

describe("determinism and the salt", () => {
  test("the same salt gives the same tokens, and the same customer on two orders keeps one token", () => {
    const a = anonymizeExport(plantedExport(), { salt: SALT }), b = anonymizeExport(plantedExport(), { salt: SALT });
    assert.equal(text(a.files), text(b.files));
    const emails = new Set((a.files[0].records as J[]).flatMap((r) => [r.email, r.customer?.email].filter(Boolean)));
    assert.equal(emails.size, 1);
  });
  test("another salt gives other tokens", () => {
    const a = anonymizeExport(plantedExport(), { salt: SALT }), b = anonymizeExport(plantedExport(), { salt: Buffer.alloc(32, 8) });
    const emailOf = (x: typeof a) => (x.files[0].records as J[]).find((r) => r.name === "#1009")!.email;
    assert.notEqual(emailOf(a), emailOf(b));
  });
  test("the command writes the salt outside the output (mode 0600), writes nothing on a failed run, refuses a directory that is not empty, and --salt-file reproduces a run", () => {
    const raw = join(scratch, "raw");
    mkdirSync(raw);
    writeFileSync(join(raw, "bulk.jsonl"), plantedExport()[0].records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const run = (...args: string[]) => spawnSync(process.execPath, [CLI, "anonymize", "--in", raw, ...args], { encoding: "utf8" });
    const first = run("--out", join(scratch, "a"));
    assert.equal(first.status, 0, first.stderr);
    assert.doesNotMatch(first.stdout + first.stderr, /Wilhelmina|Quackenbush|wilhelmina\.q/i);
    const salt = join(scratch, "a.private", "salt.key");
    assert.equal(statSync(join(scratch, "a.private")).mode & 0o777, 0o700, "the salt's directory is private");
    assert.equal(statSync(salt).mode & 0o777, 0o600);
    assert.equal(statSync(salt).size, 32);
    assert.deepEqual(readdirSync(join(scratch, "a")).sort(), ["MANIFEST.json", "anonymize-report.json", "bulk.jsonl"]);
    assert.equal(run("--out", join(scratch, "a")).status, 2, "not empty");
    const again = run("--out", join(scratch, "b"), "--salt-file", salt);
    assert.equal(again.status, 0);
    assert.equal(readFileSync(join(scratch, "b", "bulk.jsonl"), "utf8"), readFileSync(join(scratch, "a", "bulk.jsonl"), "utf8"));
    assert.equal(run("--out", join(scratch, "c")).status, 0);
    assert.notEqual(readFileSync(join(scratch, "c", "bulk.jsonl"), "utf8"), readFileSync(join(scratch, "a", "bulk.jsonl"), "utf8"));
    const manifest = JSON.parse(readFileSync(join(scratch, "a", "MANIFEST.json"), "utf8"));
    assert.equal(manifest.files[0].records, plantedExport()[0].records.length);
    assert.match(manifest.files[0].sha256, /^[0-9a-f]{64}$/);
    assert.equal(manifest.anonymizerVersion, ANONYMIZER_VERSION);
    // A file it cannot read fails the run and nothing is written.
    writeFileSync(join(raw, "orders.csv"), "Name\n#1\n");
    assert.equal(run("--out", join(scratch, "d")).status, 1);
    assert.equal(existsSync(join(scratch, "d")), false);
  });
  test("an --out holding a salt.key, or a --salt-file inside --out, is refused", () => {
    const raw = join(scratch, "raw2"), out = join(scratch, "with-salt");
    mkdirSync(raw); mkdirSync(out);
    writeFileSync(join(raw, "bulk.jsonl"), "{}\n");
    writeFileSync(join(out, "salt.key"), Buffer.alloc(32));
    const r = spawnSync(process.execPath, [CLI, "anonymize", "--in", raw, "--out", out], { encoding: "utf8" });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /salt\.key/);
    const s = spawnSync(process.execPath, [CLI, "anonymize", "--in", raw, "--out", join(scratch, "new-out"), "--salt-file", join(scratch, "new-out", "s.key")], { encoding: "utf8" });
    assert.equal(s.status, 2);
    const p = spawnSync(process.execPath, [CLI, "anonymize", "--in", raw, "--out", join(scratch, "x.private")], { encoding: "utf8" });
    assert.equal(p.status, 2, "an output named like a salt directory is refused");
  });
  test("a malformed .json file is reported by name, never by content", () => {
    const raw = join(scratch, "raw3");
    mkdirSync(raw);
    writeFileSync(join(raw, "customers.json"), "{\"email\": \"secret.person@example.com\", oops}");
    const r = spawnSync(process.execPath, [CLI, "anonymize", "--in", raw, "--out", join(scratch, "bad")], { encoding: "utf8" });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /customers\.json is not JSON/);
    assert.doesNotMatch(r.stdout + r.stderr, /secret|oops/);
  });
});

describe("numbers stay exact", () => {
  const raw = (): ExportFile[] => { const x = synthesize(); return [{ name: "bulk.jsonl", format: "jsonl", records: x.bulk }, { name: "shop.json", format: "json", records: [x.shop], shape: "object" }]; };
  test("property: under any salt, every keep-list value of the synthetic export is unchanged, and each run checks it itself", () => {
    const before = businessFacts(raw().flatMap((f) => f.records));
    assert.ok(before.length > 3000);
    for (let seed = 0; seed < 8; seed++) {
      const { files, leaks, factsChanged } = anonymizeExport(raw(), { salt: Buffer.alloc(32, seed * 31 + 1) });
      assert.deepEqual(leaks, {});
      assert.equal(factsChanged, 0);
      assert.deepEqual(businessFacts(files.flatMap((f) => f.records)), before);
    }
  });
  test("--renumber maps order numbers to a sequence and changes nothing else", () => {
    const { files, factsChanged } = anonymizeExport(raw(), { salt: SALT, renumber: true });
    assert.equal(factsChanged, 0);
    const orders = (files[0].records as J[]).filter((r) => typeof r.id === "string" && r.id.startsWith("gid://shopify/Order/"));
    assert.deepEqual(orders.map((o) => o.name).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))), orders.map((_, i) => `#${i + 1}`));
    assert.deepEqual(businessFacts(files.flatMap((f) => f.records), { renumber: true }), businessFacts(raw().flatMap((f) => f.records), { renumber: true }));
  });
  test("leakScan on the raw input reports its personal fields", () => {
    const leaks = leakScan(raw()[0].records);
    assert.ok(Object.keys(leaks).length > 10);
    assert.ok(leaks["Customer.email"] >= 1);
  });
});

describe("a customer address gid with Shopify's ?model_name= suffix", () => {
  const ADDRESS = "gid://shopify/MailingAddress/8123?model_name=CustomerAddress";
  const exportOf = (records: J[]): ExportFile[] => [{ name: "bulk.jsonl", format: "jsonl", records }];
  const order = (address: string) => ({
    id: "gid://shopify/Order/31", name: "#1031", email: P.email, currencyCode: "USD", taxesIncluded: false, processedAt: "2025-10-03T10:00:00Z",
    totalPriceSet: { shopMoney: { amount: "18.00", currencyCode: "USD" } }, totalTaxSet: { shopMoney: { amount: "0.00", currencyCode: "USD" } },
    totalDiscountsSet: { shopMoney: { amount: "0.00", currencyCode: "USD" } }, currentTotalPriceSet: { shopMoney: { amount: "18.00", currencyCode: "USD" } },
    shippingAddress: { id: address, firstName: P.first, lastName: P.last, address1: P.street, city: P.city, zip: P.zip, phone: P.phone, countryCodeV2: "US" },
  });
  const records = (address: string): J[] => [
    { id: "gid://shopify/Customer/32", firstName: P.first, lastName: P.last, email: P.email, phone: P.phone },
    { id: address, __parentId: "gid://shopify/Customer/32", firstName: P.first, lastName: P.last, address1: P.street, address2: P.line2, city: P.city, zip: P.zip, phone: P.phone, company: P.company },
    order(address),
    { id: "gid://shopify/LineItem/33", __parentId: "gid://shopify/Order/31", quantity: 1, originalUnitPriceSet: { shopMoney: { amount: "18.00", currencyCode: "USD" } }, discountAllocations: [], taxLines: [] },
  ];

  test("stays a gid, the same on every run, while the address, phone and email beside it are tokenized; the oracle's reader still parses the output", async () => {
    const run = () => anonymizeExport(exportOf(records(ADDRESS)), { salt: SALT });
    const r = run();
    assert.deepEqual(r.leaks, {});
    const [customer, address, anonOrder] = r.files[0].records as J[];
    assert.equal(address.id, ADDRESS);
    assert.equal(anonOrder.shippingAddress.id, ADDRESS);
    assert.equal(text(r.files), text(run().files));
    assert.deepEqual([address.address1, address.phone, address.firstName, anonOrder.shippingAddress.address1, anonOrder.shippingAddress.phone, anonOrder.email, customer.email]
      .map((v, i) => v === [P.street, P.phone, P.first, P.street, P.phone, P.email, P.email][i] || typeof v !== "string"), [false, false, false, false, false, false, false]);
    const out = text(r.files);
    for (const p of [P.first, P.last, P.email, P.phone, P.street, P.city, P.company]) assert.equal(out.includes(p), false, "a planted value survived");
    const { loadExport } = await import("../../oracle/export.ts");
    const path = join(scratch, "address-gid.jsonl");
    writeFileSync(path, r.files[0].records.map((x) => JSON.stringify(x)).join("\n") + "\n");
    const loaded = loadExport(path);
    assert.deepEqual([loaded.orders.map((o) => o.name), loaded.ignored], [["#1031"], { Customer: 1, MailingAddress: 1 }]);
  });

  test("only the closed CustomerAddress suffix is kept: any other suffix is tokenized, and the leak scan flags it when left raw", () => {
    for (const spoof of [`gid://shopify/MailingAddress/8124?model_name=${P.last}`, `gid://shopify/MailingAddress/8125?model_name=CustomerAddress&n=${P.email}`, `gid://shopify/Customer/8126?model_name=CustomerAddress`]) {
      const r = anonymizeExport(exportOf(records(spoof)), { salt: SALT });
      const id = String(r.files[0].records[1].id);
      assert.equal(id.startsWith("gid:") || id.includes(P.last) || id.includes(P.email), false, spoof);
      assert.deepEqual(r.leaks, {});
      assert.deepEqual(leakScan([{ id: "gid://shopify/Customer/32" }, { id: spoof, __parentId: "gid://shopify/Customer/32" }]), { [spoof.includes("Customer/") ? "Customer.id" : "MailingAddress.id"]: 1 });
    }
  });
});

describe("product media in bulk exports", () => {
  const media = ["ExternalVideo", "Video", "Model3d"].map((__typename) => ({
    __typename, id: `gid://shopify/${__typename}/42`, __parentId: "gid://shopify/Product/9", title: P.email,
  }));
  const anonymize = (records: J[]) => anonymizeExport([{ name: "bulk.jsonl", format: "jsonl", records }], { salt: SALT });

  test("keeps stable media IDs and types, masks titles and counts each product child as ignored", async () => {
    const { files, leaks, factsChanged, coverage } = anonymize(media);
    assert.deepEqual(leaks, {});
    assert.equal(factsChanged, 0);
    for (const [i, row] of files[0].records.entries()) {
      const original = media[i];
      assert.ok(row.id === original.id && row.__typename === original.__typename && row.__parentId === original.__parentId, original.__typename);
      assert.equal(coverage[`${original.__typename}.title`].tokenized, 1);
      assert.ok(!String(row.title).includes(P.email));
    }
    assert.deepEqual(files, anonymize(media).files);
    const { loadExport } = await import("../../oracle/export.ts");
    const path = join(scratch, "media.jsonl");
    writeFileSync(path, serialize(files[0]));
    assert.deepEqual(loadExport(path).ignored, { ExternalVideo: 1, Video: 1, Model3d: 1 });
  });

  test("identifies Model3d by its gid alone and rejects malformed media IDs", () => {
    const model = { id: "gid://shopify/Model3d/43" };
    assert.deepEqual(anonymize([model]).coverage["Model3d.id"], { kept: 1, tokenized: 0, dropped: 0 });
    const malformed = media.map(({ __typename, id }) => ({ __typename, id: `${id}?note=${P.email}` }));
    malformed.push({ __typename: "Model3d", id: "gid://shopify/Model9d/42" });
    for (const row of malformed) {
      const { coverage, leaks } = anonymize([row]);
      assert.equal(coverage[`${row.__typename}.id`].tokenized, 1);
      assert.deepEqual(leaks, {});
      assert.deepEqual(leakScan([row]), { [`${row.__typename}.id`]: 1 });
    }
  });

  test("refuses media under an Order", async () => {
    const { loadExport } = await import("../../oracle/export.ts");
    const order = { id: "gid://shopify/Order/1" };
    const { files } = anonymize([order, { ...media[0], __parentId: order.id }]);
    const path = join(scratch, "order-media.jsonl");
    writeFileSync(path, serialize(files[0]));
    assert.throws(() => loadExport(path), /order's child of type ExternalVideo/);
  });
});

describe("InventoryLevel gid with ?inventory_item_id= and RESTOCKED fulfillment status", () => {
  const LEVEL = "gid://shopify/InventoryLevel/123456789?inventory_item_id=987654321";
  const exportOf = (records: J[]): ExportFile[] => [{ name: "bulk.jsonl", format: "jsonl", records }];
  const records = (levelId: string): J[] => [
    {
      id: levelId, __parentId: "gid://shopify/InventoryItem/987654321",
      quantities: [{ name: "on_hand", quantity: 4 }],
      location: { id: "gid://shopify/Location/10", name: "Main", address: { address1: P.street, city: P.city, zip: P.zip, phone: P.phone } },
      email: P.email, phone: P.phone,
    },
    {
      id: "gid://shopify/Metafield/55", __parentId: levelId,
      namespace: "custom", key: "bin_note", type: "single_line_text_field", value: P.last,
    },
    {
      id: "gid://shopify/Order/1028", name: "#1028", email: P.email, phone: P.phone, currencyCode: "USD", taxesIncluded: false,
      processedAt: "2026-10-01T10:00:00Z", cancelledAt: "2026-10-01T12:00:00Z", cancelReason: "CUSTOMER",
      displayFinancialStatus: "REFUNDED", displayFulfillmentStatus: "RESTOCKED",
      totalPriceSet: { shopMoney: { amount: "25.00", currencyCode: "USD" } },
      totalTaxSet: { shopMoney: { amount: "0.00", currencyCode: "USD" } },
      totalDiscountsSet: { shopMoney: { amount: "0.00", currencyCode: "USD" } },
      totalShippingPriceSet: { shopMoney: { amount: "0.00", currencyCode: "USD" } },
      totalRefundedSet: { shopMoney: { amount: "25.00", currencyCode: "USD" } },
      currentTotalPriceSet: { shopMoney: { amount: "0.00", currencyCode: "USD" } },
      shippingAddress: { address1: P.street, city: P.city, zip: P.zip, phone: P.phone, firstName: P.first, lastName: P.last, countryCodeV2: "US" },
    },
    {
      id: "gid://shopify/LineItem/10281", __parentId: "gid://shopify/Order/1028", quantity: 1,
      originalUnitPriceSet: { shopMoney: { amount: "25.00", currencyCode: "USD" } }, discountAllocations: [], taxLines: [],
    },
    {
      id: "gid://shopify/Refund/10282", __parentId: "gid://shopify/Order/1028",
      totalRefundedSet: { shopMoney: { amount: "25.00", currencyCode: "USD" } },
      refundLineItems: { nodes: [{ lineItem: { id: "gid://shopify/LineItem/10281" }, quantity: 1, restockType: "CANCEL" }] },
    },
  ];

  test("keeps InventoryLevel gid with ?inventory_item_id=<digits> and RESTOCKED stably while anonymizing email, phone, and address, and export.ts parses the output", async () => {
    const run = () => anonymizeExport(exportOf(records(LEVEL)), { salt: SALT });
    const r = run();
    assert.deepEqual(r.leaks, {});
    assert.equal(r.factsChanged, 0);
    const [level, meta, order] = r.files[0].records as J[];
    assert.equal(level.id, LEVEL);
    assert.equal(meta.__parentId, LEVEL);
    assert.equal(order.displayFulfillmentStatus, "RESTOCKED");
    assert.equal(text(r.files), text(run().files));
    const serialized = text(r.files);
    for (const p of [P.first, P.last, P.email, P.phone, P.street, P.city]) {
      assert.equal(serialized.includes(p), false, `planted value survived: ${p}`);
    }
    const { loadExport } = await import("../../oracle/export.ts");
    const { recompute } = await import("../../oracle/recompute.ts");
    const path = join(scratch, "inventory-level-restocked.jsonl");
    writeFileSync(path, r.files[0].records.map((x) => JSON.stringify(x)).join("\n") + "\n");
    const loaded = loadExport(path);
    assert.deepEqual(loaded.orders.map((o) => o.name), ["#1028"]);
    assert.deepEqual(loaded.ignored, { InventoryLevel: 1, Metafield: 1 });
    assert.equal(recompute(loaded).verdict, "pass");
  });

  test("rejects PII-looking InventoryLevel query parameters and unknown fulfillment statuses in anonymization and leakScan", () => {
    for (const spoof of [
      `gid://shopify/InventoryLevel/123456789?inventory_item_id=${P.email}`,
      `gid://shopify/InventoryLevel/123456789?inventory_item_id=987654321&note=${P.last}`,
      `gid://shopify/InventoryLevel/123456789?other=987654321`,
      `gid://shopify/Customer/123456789?inventory_item_id=987654321`,
    ]) {
      const r = anonymizeExport(exportOf(records(spoof)), { salt: SALT });
      const id = String(r.files[0].records[0].id);
      assert.equal(id.startsWith("gid:") || id.includes(P.email) || id.includes(P.last), false, spoof);
      assert.deepEqual(r.leaks, {});
      assert.deepEqual(
        leakScan([{ id: spoof, __parentId: "gid://shopify/InventoryItem/987654321" }]),
        { [spoof.includes("Customer/") ? "Customer.id" : "InventoryLevel.id"]: 1 },
      );
    }
    assert.deepEqual(
      leakScan([{ id: "gid://shopify/Order/1028", name: "#1028", displayFulfillmentStatus: `RESTOCKED_${P.last}` }]),
      { "Order.displayFulfillmentStatus": 1 },
    );
  });
});
