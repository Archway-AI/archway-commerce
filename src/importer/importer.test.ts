// The importer end to end against the real app and a seeded mock shop: files in, governed admin actions out, nothing written twice.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { mockShop, ADMIN_TOKEN } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { API_VERSION } from "../http/api-version.ts";
import { appApi } from "./api.ts";
import { parseCsv, parseCsvRecords, toCsv } from "./csv.ts";
import { readInputs } from "./files.ts";
import { parseMinor } from "./model.ts";
import type { MetafieldDraft } from "./model.ts";
import { runImport } from "./run.ts";

const FIX = new URL("../../scripts/import-shopify/fixtures/", import.meta.url);
const fixture = (n: string) => new URL(n, FIX).pathname;
const ALL = { products: [fixture("products.csv")], customers: [fixture("customers.csv")], discounts: [fixture("discounts.csv")], bulk: [fixture("bulk.jsonl")] };

describe("csv and money", () => {
  test("quotes, doubled quotes, embedded newlines, BOM and CRLF", () => {
    const rows = parseCsv('﻿a,b\r\n"x, ""y""","line1\nline2"\r\n,\r\n');
    assert.deepEqual(rows, [["a", "b"], ['x, "y"', "line1\nline2"], ["", ""]]);
    assert.deepEqual(parseCsv(toCsv(["h"], [['a"b,c\n']])), [["h"], ['a"b,c\n']]);
    assert.throws(() => parseCsv('a\n"open'), /quoted/);
    assert.equal(parseCsvRecords("a,b\n1\n\n").records[0].b, "");
  });
  test("decimal money is exact and refuses what a currency cannot hold", () => {
    assert.equal(parseMinor("24.00", "USD"), 2400);
    assert.equal(parseMinor("0.1", "USD"), 10);
    assert.equal(parseMinor("1500", "JPY"), 1500);
    assert.throws(() => parseMinor("1.005", "USD"), /decimals/);
    assert.throws(() => parseMinor("abc", "USD"), /not an amount/);
  });
});

describe("the importer", () => {
  let s: MockShop, currency: string;
  const api = () => appApi(s.app, s.orgId, ADMIN_TOKEN);
  const load = (inputs = ALL) => readInputs(inputs, currency);
  const outboxCount = async () => Number((await s.one<{ n: string }>("select count(*) n from base.cm__outbox where org_id = $1", [s.orgId])).n);

  before(async () => { s = await mockShop("imp"); currency = (await s.one<{ currency: string }>("select currency from base.cm__shops limit 1")).currency; });
  after(async () => { await s.dropAll(); });

  test("a dry run reads, decides and writes nothing", async () => {
    const before = await outboxCount();
    const { drafts } = load();
    assert.equal(drafts.errors.length, 0, JSON.stringify(drafts.errors));
    const report = await runImport(drafts, { api: api(), dryRun: true, by: "test" });
    assert.equal(report.dryRun, true);
    assert.equal(report.counts.product?.create, 4); // mock-tee, mock-mug, mock-card, bulk-hat
    assert.equal(report.counts.customer?.create, 5);
    assert.equal(report.counts.order?.create, 1);
    assert.equal(report.counts.discount?.create, 2);
    assert.equal(await outboxCount(), before);
    assert.equal((await s.one<{ n: string }>("select count(*) n from base.cm__products where handle = 'mock-tee'")).n, "0");
    assert.equal(report.runId, null);
  });

  test("the real run writes through governed actions and queues their events", async () => {
    const { drafts, format } = load();
    const report = await runImport(drafts, { api: api(), dryRun: false, by: "test", format });
    assert.deepEqual(report.errors, [], JSON.stringify(report.errors));
    assert.ok(report.runId);
    const tee = await s.ok("GET", "/products?handle=mock-tee");
    assert.equal(tee.product.variants.length, 3);
    assert.equal(tee.product.title, "Mock Tee");
    assert.equal(tee.product.descriptionHtml, '<p>A soft, "everyday" tee.</p>');
    assert.deepEqual(tee.product.tags.sort(), ["cotton", "summer"]);
    const byAny = (sku: string) => tee.product.variants.find((v: any) => v.sku === sku);
    assert.equal(byAny("TEE-S-BLU").priceMinor, 2400);
    assert.equal(byAny("TEE-S-BLU").compareAtMinor, 3000);
    assert.equal(byAny("TEE-S-BLU").onHand, 12);
    assert.equal(byAny("TEE-L-BLU").priceMinor, 2650);
    assert.equal(byAny("TEE-L-BLU").inventoryPolicy, "continue");
    assert.equal(byAny("TEE-S-BLU").image, "https://cdn.mock.shop/tee-blue.jpg");
    assert.deepEqual(tee.product.media.map((m: any) => m.url), ["https://cdn.mock.shop/tee-blue.jpg", "https://cdn.mock.shop/tee-back.jpg"]);
    assert.deepEqual(tee.product.metafields, [{ namespace: "custom", key: "material", type: "single_line_text_field", value: "Organic cotton" }]);
    assert.equal((await s.ok("GET", "/products?handle=mock-card")).product.status, "draft");
    const hat = (await s.ok("GET", "/products?handle=bulk-hat")).product;
    assert.equal(hat.variants[0].weightGrams, 250);
    assert.equal(hat.variants[0].onHand, 15);

    // Every write went through governance: the ledger holds the actions, and the outbox the catalogue's events. The historical customers and
    // orders queue none: a run is silent unless it sets liveEvents (src/importer/quiet.ts).
    const actions = (await s.t_pool_rows("select distinct action from base.cm__gov_requests where org_id = $1", [s.orgId])).map((r) => r.action);
    for (const a of ["cm.product.create", "cm.variant.create", "cm.inventory.set", "cm.product_media.set", "cm.metafield.set", "cm.customer.create", "cm.discount.create", "cm.order.import", "cm.import.record_run"]) assert.ok(actions.includes(a), a);
    const topics = new Set(await s.topics());
    for (const t of ["products/create", "discounts/create", "imports/create"]) assert.ok(topics.has(t), t);
    for (const t of ["customers/create", "customers/marketing_consent_update", "customer_addresses/create", "orders/create", "refunds/create", "fulfillments/create"]) assert.ok(!topics.has(t), t);
  });

  test("consent: only an explicit yes subscribes, unsubscribed is recorded, a later decision is never overwritten", async () => {
    const consent = async (email: string) => s.t_pool_rows("select cc.state, cc.source from base.cm__customer_consents cc join base.cm__customers c on c.id = cc.customer_id and c.org_id = cc.org_id where c.email = $1", [email]);
    assert.deepEqual(await consent("ada@example.com"), [{ state: "subscribed", source: "import" }]);
    assert.deepEqual(await consent("grace@example.com"), []); // "no": nothing recorded, nobody subscribed
    assert.deepEqual(await consent("alan@example.com"), [{ state: "unsubscribed", source: "import" }]);
    assert.deepEqual(await consent("bulk.buyer@example.com"), [{ state: "subscribed", source: "import" }]);
    assert.equal((await s.one<{ at: Date }>("select marketing_consent_at at from base.cm__customers where email = 'bulk.buyer@example.com'")).at.toISOString(), "2025-06-01T12:00:00.000Z");
    const ada = (await s.ok("GET", "/customers?email=ada@example.com")).customer;
    assert.equal(ada.addresses.length, 1);
    await s.ok("POST", `/customers/${ada.id}/marketing-consent`, { state: "unsubscribed" });
    const report = await runImport(load().drafts, { api: api(), dryRun: false, by: "test" });
    assert.deepEqual(report.errors, []);
    assert.deepEqual((await consent("ada@example.com")).map((r) => r.state), ["subscribed", "unsubscribed"]); // the shopper's later choice stands
  });

  test("a rerun of the same files writes nothing", async () => {
    const before = await outboxCount();
    const rows = async () => s.t_pool_rows("select (select count(*) from base.cm__products) p, (select count(*) from base.cm__variants) v, (select count(*) from base.cm__customers) c, (select count(*) from base.cm__orders) o, (select count(*) from base.cm__media) m, (select count(*) from base.cm__customer_addresses) a, (select count(*) from base.cm__discount_codes) d, (select sum(version) from base.cm__variants) vv, (select sum(version) from base.cm__products) pv, (select next_order_number from base.cm__shop_counters) n");
    const state = await rows();
    const report = await runImport(load().drafts, { api: api(), dryRun: false, by: "test", record: false });
    assert.deepEqual(report.errors, []);
    for (const [kind, c] of Object.entries(report.counts)) assert.deepEqual(Object.keys(c), ["unchanged"], `${kind}: ${JSON.stringify(c)}`);
    assert.equal(await outboxCount(), before);
    assert.deepEqual(await rows(), state);
  });

  test("imports customer tags and an address without a province", async () => {
    const sourceId = "10901";
    const email = "missing-province@example.com";
    const tags = ["vip", "wholesale"];
    const address = { address1: "1 Maple Street", city: "Ottawa", countryCodeV2: "CA", provinceCode: null };
    const { drafts } = readInputs({ bulk: ["customer.jsonl"] }, currency, () => JSON.stringify({
      id: `gid://shopify/Customer/${sourceId}`, email, tags, addresses: [address],
    }));
    const report = await runImport(drafts, { api: api(), dryRun: false, by: "test", record: false });
    assert.deepEqual(report.errors, []);
    assert.equal(report.counts.customer?.create, 1);
    const { customer } = await s.ok("GET", `/imports/customer?sourceId=${sourceId}`);
    assert.equal(customer.email, email);
    assert.deepEqual(customer.tags, tags);
    assert.deepEqual(customer.addresses.map(({ address1, city, countryCode, provinceCode }: Record<string, unknown>) => ({ address1, city, countryCode, provinceCode })), [
      { address1: "1 Maple Street", city: "Ottawa", countryCode: "CA", provinceCode: null },
    ]);
  });

  test("stock at a second location does not make a rerun write: the CSV quantity is compared with the location the stock write goes to", async () => {
    const { drafts } = load();
    const location = "ffffffff-ffff-4fff-8fff-fffffffffff2";
    await s.t_pool_rows("insert into base.cm__locations (org_id, id, name) values ($1, $2, 'Second') on conflict do nothing", [s.orgId, location]);
    const tee = (await s.ok("GET", "/products?handle=mock-tee")).product;
    await s.ok("POST", "/inventory/adjustments", { reason: "received", name: "on_hand", changes: [{ delta: 9, inventoryItemId: tee.variants[0].id, locationId: location }] });
    const after = (await s.ok("GET", "/products?handle=mock-tee")).product;
    assert.equal(after.variants[0].onHand, tee.variants[0].onHand + 9, "the view's onHand is the sum over locations");
    assert.equal(after.variants[0].onHandAtDefault, tee.variants[0].onHandAtDefault, "and onHandAtDefault is the default location's");
    const report = await runImport(drafts, { api: api(), dryRun: false, by: "test", record: false });
    assert.deepEqual(report.counts.product, { unchanged: 4 }, JSON.stringify(report.items));
    // Put the second location back as it was: the export test below reads the totals.
    await s.ok("POST", "/inventory/adjustments", { reason: "correction", name: "on_hand", changes: [{ delta: -9, inventoryItemId: tee.variants[0].id, locationId: location }] });
  });

  test("an imported order is history: money adds up, stock and mail are untouched, the number is kept", async () => {
    const order = (await s.t_pool_rows("select * from base.cm__orders where source = 'shopify' and source_id = '3001'"))[0];
    assert.equal(order.number, 2001);
    assert.equal(order.email, "bulk.buyer@example.com");
    assert.equal(order.total_minor, "5150");
    assert.equal(order.captured_minor, "5150");
    assert.equal(order.refunded_minor, "1200");
    assert.equal(order.financial_status, "partially_refunded");
    assert.equal(order.fulfillment_status, "fulfilled");
    assert.equal(order.tax_minor, "350");
    assert.equal((await s.one<{ n: number }>("select next_order_number n from base.cm__shop_counters")).n >= 2002, true);
    const lines = await s.t_pool_rows("select sku, quantity, unit_price_minor, discount_minor, variant_id is not null linked from base.cm__order_lines where order_id = $1 order by sku", [order.id]);
    assert.deepEqual(lines.map((l) => [l.sku, l.quantity, l.linked]), [["HAT-1", 2, true], ["MUG-1", 1, true]]);
    assert.equal(lines.reduce((a, l) => a + Number(l.discount_minor), 0), 500);
    assert.equal((await s.t_pool_rows("select 1 from base.cm__inventory_adjustments a join base.cm__variants v on v.id = a.variant_id where v.sku = 'HAT-1' and a.committed_delta <> 0")).length, 0);
    // The import queued no row for the order, so no confirmation, refund notice or webhook goes out for it (src/importer/quiet.ts).
    const mail = await s.t_pool_rows("select payload from base.cm__outbox where payload ->> 'id' = $1 or payload ->> 'order_id' = $1", [order.legacy_id]);
    assert.deepEqual(mail, []);
    const customerOfOrder = await s.one<{ email: string }>("select c.email from base.cm__customers c where c.id = $1", [order.customer_id]);
    assert.equal(customerOfOrder.email, "bulk.buyer@example.com");
    const { readFileSync: read } = await import("node:fs");
    const { rows: bad } = await s.t_pool_rows_raw(read(new URL("../../scripts/check-invariants.sql", import.meta.url), "utf8"));
    assert.deepEqual(bad, []);
  });

  test("a redacted customer is skipped, a bad order is reported, neither stops the run", async () => {
    const grace = (await s.ok("GET", "/customers?email=grace@example.com")).customer;
    await s.ok("POST", `/customers/${grace.id}/privacy/redact`, { by: "ops", force: true });
    const { drafts } = load({ customers: [fixture("customers.csv")] } as never);
    drafts.orders.push({ ref: "#bad", warnings: [], body: { sourceIdentifier: "9999", email: "x@example.com", currency: "USD", processedAt: "2025-01-01T00:00:00Z", financialStatus: "PAID", totalMinor: 100, lineItems: [{ title: "T", quantity: 1, priceMinor: 500 }] } });
    const report = await runImport(drafts, { api: api(), dryRun: false, by: "test", record: false });
    const item = (kind: string, ref: string) => report.items.find((i) => i.kind === kind && i.ref === ref)!;
    assert.equal(item("customer", "customers.csv line 3").action, "skip");
    assert.equal(item("order", "#bad").action, "error");
    assert.match(item("order", "#bad").detail!, /less than the lines/);
    assert.equal((await s.t_pool_rows("select 1 from base.cm__orders where source_id = '9999'")).length, 0);
  });

  test("Archway's product export imports back unchanged, and into another shop as the same products", async () => {
    const res = await s.app.request(`/admin/v1/orgs/${s.orgId}/products/export.csv`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    assert.equal(res.status, 200);
    const csv = await res.text();
    assert.match(csv, /^Handle,Title,/);
    const { drafts } = readInputs({ products: ["export.csv"] }, currency, () => csv);
    assert.deepEqual(drafts.errors, []);
    const again = await runImport(drafts, { api: api(), dryRun: false, by: "test", record: false });
    for (const i of again.items) assert.equal(i.action, "unchanged", `${i.ref}: ${i.detail}`);

    const other = await mockShop("imp2");
    try {
      const into = appApi(other.app, other.orgId, ADMIN_TOKEN);
      const copy = await runImport(readInputs({ products: ["export.csv"] }, currency, () => csv).drafts, { api: into, dryRun: false, by: "test", record: false });
      assert.deepEqual(copy.errors, []);
      for (const handle of ["mock-tee", "mock-mug", "mock-card", "bulk-hat"]) {
        const strip = (p: any) => JSON.parse(JSON.stringify(p, (k, v) => (k === "id" || k === "version" ? undefined : v)));
        assert.deepEqual(strip((await other.ok("GET", `/products?handle=${handle}`)).product), strip((await s.ok("GET", `/products?handle=${handle}`)).product), handle);
      }
    } finally { await other.dropAll(); }
  });

  test("customers export is Shopify's shape and carries consent as yes/no", async () => {
    const res = await s.app.request(`/admin/v1/orgs/${s.orgId}/customers/export.csv`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    const { records } = parseCsvRecords(await res.text());
    const bulk = records.find((r) => r["Email"] === "bulk.buyer@example.com")!;
    assert.equal(bulk["Accepts Email Marketing"], "yes");
    assert.equal(bulk["Default Address City"], "Portland");
    assert.equal(records.find((r) => r["Email"] === "grace@example.com"), undefined); // redacted
  });

  test("customer CSV exports the latest SMS decision and reimport preserves a withdrawal", async () => {
    const email = "sms-csv@example.com";
    const { id } = await s.ok("POST", "/customers", { email, phone: "+14155550123" }, 201);
    await s.ok("PUT", "/customers/" + id + "/sms-marketing-consent", { smsMarketingConsent: { marketingState: "SUBSCRIBED" } });
    const exportCsv = async () => (await s.app.request("/admin/v1/orgs/" + s.orgId + "/customers/export.csv?q=" + email, {
      headers: { authorization: "Bearer " + ADMIN_TOKEN },
    })).text();
    assert.equal(parseCsvRecords(await exportCsv()).records[0]["Accepts SMS Marketing"], "yes");

    await s.t_pool_rows("update base.cm__customers set sms_marketing_consent = '{\"marketingState\":\"SUBSCRIBED\"}' where org_id = $1 and id = $2", [s.orgId, id]);
    await s.ok("PUT", "/customers/" + id + "/sms-marketing-consent", { smsMarketingConsent: { marketingState: "UNSUBSCRIBED" } });
    const exported = await exportCsv();
    assert.equal(parseCsvRecords(exported).records[0]["Accepts SMS Marketing"], "no");
    const rows = parseCsv(exported);
    rows[1][rows[0].indexOf("First Name")] = "Updated";
    const { drafts } = readInputs({ customers: ["customers.csv"] }, currency, () => toCsv(rows[0], rows.slice(1)));
    const report = await runImport(drafts, { api: api(), dryRun: false, by: "test" });
    assert.deepEqual(report.errors, []);
    const customer = await s.ok("GET", "/customers/" + id);
    assert.equal(customer.firstName, "Updated");
    assert.equal(customer.smsMarketingConsent.marketingState, "UNSUBSCRIBED");
  });

  test("Shopify marketing states import with consent history only for recorded decisions", async (t) => {
    const cases = [
      { state: "NEVER_SUBSCRIBED", emailDecision: null, smsDecision: null, id: 901 },
      { state: "NOT_SUBSCRIBED", emailDecision: null, smsDecision: null, id: 902 },
      { state: "REDACTED", emailDecision: null, smsDecision: null, id: 903 },
      { state: "INVALID", emailDecision: null, smsDecision: null, id: 904 },
      { state: "SUBSCRIBED", emailDecision: "subscribed", smsDecision: "subscribed", id: 905 },
      { state: "UNSUBSCRIBED", emailDecision: "unsubscribed", smsDecision: "unsubscribed", id: 906 },
      { state: "PENDING", emailDecision: null, smsDecision: "pending", id: 907 },
    ];
    const updatedAt = "2025-06-01T12:00:00.000Z";
    for (const { state, emailDecision, smsDecision, id } of cases) {
      await t.test(state, async () => {
        const email = `consent-${id}@example.invalid`;
        const draft = (firstName: string) => readInputs({ bulk: ["customers.jsonl"] }, currency, () => JSON.stringify({
          id: `gid://shopify/Customer/${id}`, firstName,
          defaultEmailAddress: { emailAddress: email, marketingState: state, marketingUpdatedAt: updatedAt },
          defaultPhoneNumber: { phoneNumber: "+12025550100", smsMarketingConsent: state === "INVALID" ? null : { state, updatedAt } },
        })).drafts;
        const run = (firstName: string) => runImport(draft(firstName), { api: api(), dryRun: false, by: "test", record: false });
        const created = await run("Before");
        assert.deepEqual(created.errors, []);
        assert.deepEqual(created.counts.customer, { create: 1 });

        const { customer: { id: customerId } } = await s.ok("GET", `/customers?email=${email}`);
        const customer = await s.ok("GET", `/customers/${customerId}`);
        assert.equal(customer.acceptsMarketing, emailDecision === "subscribed");
        assert.equal(customer.emailMarketingConsent.marketingState, emailDecision === "subscribed" ? "SUBSCRIBED" : "NOT_SUBSCRIBED");
        assert.equal(customer.emailMarketingConsent.consentUpdatedAt, emailDecision ? updatedAt : null);
        assert.equal(customer.smsMarketingConsent.marketingState, (smsDecision ?? "not_subscribed").toUpperCase());
        assert.equal(customer.smsMarketingConsent.consentUpdatedAt, smsDecision ? updatedAt : null);

        const updated = await run("After");
        assert.deepEqual(updated.errors, []);
        assert.deepEqual(updated.counts.customer, { update: 1 });
        const current = await s.ok("GET", `/customers/${customer.id}`);
        assert.equal(current.firstName, "After");
        assert.deepEqual(current.emailMarketingConsent, customer.emailMarketingConsent);
        assert.deepEqual(current.smsMarketingConsent, customer.smsMarketingConsent);

        const ledger = await s.t_pool_rows("select channel, state, source from base.cm__customer_consents where org_id = $1 and customer_id = $2 order by channel", [s.orgId, customer.id]);
        assert.deepEqual(ledger, [
          ...(emailDecision ? [{ channel: "email", state: emailDecision, source: "import" }] : []),
          ...(smsDecision ? [{ channel: "sms", state: smsDecision, source: "import" }] : []),
        ]);
      });
    }
  });

  test("the governed customer import accepts NEVER_SUBSCRIBED email consent", async () => {
    const { id } = await s.ok("POST", "/customers", {
      source: "import", email: "never-email@example.invalid", emailMarketingConsent: { marketingState: "NEVER_SUBSCRIBED" },
    }, 201);
    const customer = await s.ok("GET", `/customers/${id}`);
    assert.equal(customer.emailMarketingConsent.marketingState, "NOT_SUBSCRIBED");
    assert.equal(customer.emailMarketingConsent.consentUpdatedAt, null);
    assert.deepEqual(await s.t_pool_rows("select state from base.cm__customer_consents where org_id = $1 and customer_id = $2", [s.orgId, id]), []);
  });

  test("the governed customer import still rejects unknown marketing states", async () => {
    const cases = [
      ["smsMarketingConsent", "marketingState must be one of SUBSCRIBED, UNSUBSCRIBED, PENDING", ["input", "smsMarketingConsent", "marketingState"], "INCLUSION"],
      ["emailMarketingConsent", "emailMarketingConsent.marketingState must be one of SUBSCRIBED, UNSUBSCRIBED, NOT_SUBSCRIBED, PENDING, REDACTED, INVALID", ["emailMarketingConsent", "marketingState"], "INVALID"],
    ] as const;
    for (const [channel, message, field, code] of cases) {
      const email = `unknown-${channel.toLowerCase()}@example.invalid`;
      const result = await s.admin("POST", "/customers", { source: "import", email, [channel]: { marketingState: "UNKNOWN" } });
      assert.equal(result.status, 400);
      assert.equal(result.json.error, message);
      assert.deepEqual(result.json.userErrors, [{ field, message, code }]);
      assert.equal((await s.ok("GET", `/customers?email=${email}`)).customer, null);
    }
  });

  test("an undated SMS opt-in is ignored on an import that also updates customer details", async () => {
    const email = "sms-legacy@example.com";
    const { id } = await s.ok("POST", "/customers", { email, phone: "+14155550124" }, 201);
    await s.ok("PUT", "/customers/" + id + "/sms-marketing-consent", { smsMarketingConsent: { marketingState: "UNSUBSCRIBED" } });
    const stale = "Email,First Name,Accepts SMS Marketing\n" + email + ",Updated,yes\n";
    const { drafts } = readInputs({ customers: ["customers.csv"] }, currency, () => stale);
    const report = await runImport(drafts, { api: api(), dryRun: false, by: "test" });
    assert.deepEqual(report.errors, []);
    const customer = await s.ok("GET", "/customers/" + id);
    assert.equal(customer.firstName, "Updated");
    assert.equal(customer.smsMarketingConsent.marketingState, "UNSUBSCRIBED");

    await s.ok("PATCH", "/customers/" + id, { expectedVersion: customer.version, source: "import", smsMarketingConsent: { marketingState: "SUBSCRIBED" } });
    assert.deepEqual(await s.t_pool_rows("select state from base.cm__customer_consents where org_id = $1 and customer_id = $2 and channel = 'sms'", [s.orgId, id]), [{ state: "unsubscribed" }]);
  });

  test("a bulk product rating keeps Shopify decimal strings through Admin and Storefront GraphQL", async () => {
    const id = "gid://shopify/Product/10903";
    const handle = "rated-book";
    const field = { namespace: "reviews", key: "rating", type: "rating" };
    const value = '{"scale_min":"1.0","scale_max":"5.0","value":"4.67"}';
    await s.ok("POST", "/metafield-definitions", {
      ...field, ownerType: "PRODUCT", name: "Rating", storefrontAccess: true,
      validations: [{ name: "scale_min", value: "1" }, { name: "scale_max", value: "5" }],
    }, 201);
    const jsonl = [
      { id, handle, title: "Rated book", status: "ACTIVE" },
      { id: "gid://shopify/ProductVariant/109031", __parentId: id, price: "18.00", sku: "BOOK-1" },
      { id: "gid://shopify/Metafield/109032", __parentId: id, ...field, value },
    ].map((row) => JSON.stringify(row)).join("\n");
    const { drafts, format } = readInputs({ bulk: ["ratings.jsonl"] }, currency, () => jsonl);
    const report = await runImport(drafts, { api: api(), dryRun: false, by: "test", format });
    assert.deepEqual(report.errors, []);

    const selection = `metafield(namespace: "reviews", key: "rating") { namespace key type value }`;
    const admin = await s.app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
      body: JSON.stringify({ query: `{ productByHandle(handle: "${handle}") { ${selection} } }` }),
    });
    assert.equal(admin.status, 200);
    const expected = { metafield: { ...field, value } };
    const result = await admin.json() as { data: { productByHandle: unknown }; errors?: unknown };
    assert.equal(result.errors, undefined);
    assert.deepEqual(result.data.productByHandle, expected);
    const storefront = await s.gql(`{ product(handle: "${handle}") { ${selection} } }`);
    assert.equal(storefront.errors, undefined);
    assert.deepEqual(storefront.data.product, expected);
  });

  test("a file that is not a Shopify export is refused with a reason", () => {
    const { drafts } = readInputs({ products: ["x"], customers: ["y"] }, "USD", (p) => (p === "x" ? "Foo,Bar\n1,2\n" : "Foo\n1\n"));
    assert.equal(drafts.errors.length, 2);
    assert.match(drafts.errors[0].message, /not a Shopify product export/);
  });

  test("the importer never reaches for Shopify", () => {
    for (const f of ["api.ts", "run.ts", "files.ts", "bulk.ts", "shopify-csv.ts"]) {
      const text = readFileSync(new URL(`./${f}`, import.meta.url), "utf8").replace(/\/\/.*$/gm, "");
      assert.doesNotMatch(text, /myshopify\.com|X-Shopify-Access-Token|admin\/api\/\d|oauth\/authorize|bulkOperationRunQuery/i, f);
    }
  });
});

test("bulk imports legacy product metafields and writes none on a rerun", async (t) => {
  const s = await mockShop("imp_legacy_metafields");
  t.after(() => s.dropAll());
  const { currency } = await s.one<{ currency: string }>("select currency from base.cm__shops limit 1");
  const id = "gid://shopify/Product/10902";
  const handle = "legacy-metafields";
  const metafields = [
    { namespace: "global", key: "title_tag", legacyType: "string", type: "single_line_text_field", value: "Synthetic product title" },
    { namespace: "global", key: "description_tag", legacyType: "string", type: "multi_line_text_field", value: "Line one\nLine two" },
    { namespace: "custom", key: "care", legacyType: "string", type: "multi_line_text_field", value: "Wash cold\rHang dry" },
    { namespace: "custom", key: "rank", legacyType: "integer", type: "number_integer", value: "42" },
    { namespace: "custom", key: "config", legacyType: "json_string", type: "json", value: '{"priority": 2}' },
  ];
  const jsonl = [
    { id, handle, title: "Legacy metafields" },
    ...metafields.map(({ legacyType, type, ...field }, i) => ({
      id: `gid://shopify/Metafield/${10902 + i}`, __parentId: id, ...field, type: legacyType,
    })),
  ].map((row) => JSON.stringify(row)).join("\n");
  const realApi = appApi(s.app, s.orgId, ADMIN_TOKEN);
  let metafieldWrites = 0;
  const importApi: typeof realApi = {
    call(method, path, body) {
      if (method === "PUT" && path === "/metafields") metafieldWrites++;
      return realApi.call(method, path, body);
    },
  };
  const run = () => runImport(readInputs({ bulk: ["legacy-metafields.jsonl"] }, currency, () => jsonl).drafts,
    { api: importApi, dryRun: false, by: "test", format: "bulk_jsonl", record: false });

  const first = await run();
  assert.deepEqual(first.errors, []);
  assert.deepEqual(first.counts.product, { create: 1 });
  const { product } = await s.ok("GET", `/products?handle=${handle}`);
  const byKey = (a: MetafieldDraft, b: MetafieldDraft) => a.key.localeCompare(b.key);
  assert.deepEqual(product.metafields.sort(byKey), metafields.map(({ legacyType, ...field }) => field).sort(byKey));

  metafieldWrites = 0;
  const second = await run();
  assert.deepEqual(second.errors, []);
  assert.deepEqual(second.counts.product, { unchanged: 1 });
  assert.equal(metafieldWrites, 0);
});

test("bulk JSONL and CSV customer imports normalize US/CA phones, drop unparseable phones, and keep strict direct validation", async (t) => {
  const s = await mockShop("imp_phone_norm");
  t.after(() => s.dropAll());
  const { currency } = await s.one<{ currency: string }>("select currency from base.cm__shops limit 1");
  const realApi = appApi(s.app, s.orgId, ADMIN_TOKEN);

  const jsonl = [
    {
      id: "gid://shopify/Customer/91001",
      firstName: "Avery",
      lastName: "Northwind",
      defaultEmailAddress: { emailAddress: "bulk.phone@northwind.example" },
      defaultPhoneNumber: { phoneNumber: "(555) 555-0199" },
      defaultAddress: { address1: "100 Harbor Way", city: "Portland", provinceCode: "OR", countryCodeV2: "US", zip: "97201", phone: "(555) 555-0199" },
      addressesV2: {
        nodes: [
          { id: "gid://shopify/MailingAddress/910011", address1: "200 Maple Rd", city: "Toronto", provinceCode: "ON", countryCodeV2: "CA", zip: "M5V 1A1", phone: "1-555-555-0144" },
          { id: "gid://shopify/MailingAddress/910012", address1: "50 Summit Way", city: "Denver", provinceCode: "CO", countryCodeV2: "US", zip: "80202", phone: "(555) 555-0199 ext 8" },
        ],
      },
    },
    {
      id: "gid://shopify/Customer/91002",
      firstName: "Taylor",
      lastName: "Alpine",
      defaultEmailAddress: { emailAddress: "bulk.invalid@alpine.example" },
      defaultPhoneNumber: { phoneNumber: "N/A" },
      defaultAddress: { address1: "14 Baker Ln", city: "London", countryCodeV2: "GB", zip: "NW1 6XE", phone: "020 7946 0958" },
    },
  ].map((row) => JSON.stringify(row)).join("\n");

  const csv = [
    "Email,First Name,Last Name,Phone,Default Address Address1,Default Address City,Default Address Province Code,Default Address Country Code,Default Address Zip,Default Address Phone",
    'csv.phone@northwind.example,Jordan,Northwind,"(555) 555-0155",300 Pine St,Seattle,WA,US,98101,"555-555-0156"',
    'csv.invalid@alpine.example,Robin,Alpine,"ext 99",400 Oak St,Austin,TX,US,78701,"invalid"',
  ].join("\n");

  const runBulk = () => runImport(
    readInputs({ bulk: ["customers.jsonl"], customers: ["customers.csv"] }, currency, (p) => (p === "customers.jsonl" ? jsonl : csv)).drafts,
    { api: realApi, dryRun: false, by: "test", format: "mixed", record: false },
  );

  const first = await runBulk();
  assert.deepEqual(first.errors, []);
  assert.deepEqual(first.counts.customer, { create: 4 });

  const bulk1 = (await s.ok("GET", "/customers?email=bulk.phone@northwind.example")).customer;
  assert.equal(bulk1.phone, "+15555550199");
  assert.deepEqual(
    bulk1.addresses.map((a: any) => ({ address1: a.address1, phone: a.phone })),
    [
      { address1: "100 Harbor Way", phone: "+15555550199" },
      { address1: "200 Maple Rd", phone: "+15555550144" },
      { address1: "50 Summit Way", phone: null },
    ],
  );

  const bulk2 = (await s.ok("GET", "/customers?email=bulk.invalid@alpine.example")).customer;
  assert.equal(bulk2.phone, null);
  assert.equal(bulk2.addresses[0].phone, null);

  const csv1 = (await s.ok("GET", "/customers?email=csv.phone@northwind.example")).customer;
  assert.equal(csv1.phone, "+15555550155");
  assert.equal(csv1.addresses[0].phone, "+15555550156");

  const csv2 = (await s.ok("GET", "/customers?email=csv.invalid@alpine.example")).customer;
  assert.equal(csv2.phone, null);
  assert.equal(csv2.addresses[0].phone, null);

  // Idempotent rerun produces zero writes and zero errors.
  const second = await runBulk();
  assert.deepEqual(second.errors, []);
  assert.deepEqual(second.counts.customer, { unchanged: 4 });

  // Direct Admin writes must remain strictly validated.
  const directBad = await s.admin("POST", "/customers", {
    email: "strict.admin@northwind.example",
    addresses: [{ address1: "100 Harbor Way", city: "Portland", provinceCode: "OR", countryCode: "US", zip: "97201", phone: "(555) 555-0199" }],
  });
  assert.equal(directBad.status, 400);
  assert.match(String(directBad.json.error), /addresses: Phone is invalid/);
});
