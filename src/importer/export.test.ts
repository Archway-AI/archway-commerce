import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { testDatabase } from "../checkout/test-support.ts";
import { LOCATIONS } from "../../scripts/pilot-store/bootstrap.ts";
import { categoryOf } from "../../scripts/pilot-store/catalogue.ts";
import { DEFAULTS } from "../../scripts/pilot-store/lib.ts";
import type { Admin } from "../../scripts/pilot-store/lib.ts";
import { defineCustomFields, importCatalogue, setCategories, stockSecondLocation } from "../../scripts/pilot-store/stage-catalogue.ts";
import { bundle, discounts, giftCard } from "../../scripts/pilot-store/stage-merchandising.ts";
import { ADMIN_TOKEN } from "../content/test-support.ts";
import { locations, orgs, shops, taxonomyCategories } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { seedKey } from "../governance/test-support.ts";
import { createApp } from "../server.ts";
import { appApi } from "./api.ts";
import { parseCsvRecords } from "./csv.ts";
import { readInputs } from "./files.ts";
import { runImport } from "./run.ts";

const resources = ["products", "customers", "orders", "discounts", "gift-cards", "inventory"] as const;

describe("admin CSV exports", () => {
  let source: Awaited<ReturnType<typeof testDatabase>>;
  let sourceApp: Awaited<ReturnType<typeof createApp>>;
  let pilot: Admin;
  let target: Awaited<ReturnType<typeof testDatabase>>;
  let orgId: string;
  let app: Awaited<ReturnType<typeof createApp>>;

  before(async () => {
    source = await testDatabase("csvsrc");
    target = await testDatabase("csvdst");
    orgId = randomUUIDv7();
    const init = async (db: typeof source.db, id: string, name: string) => {
      await db.insert(orgs).values({ id, name });
      await db.insert(shops).values({ orgId: id, name, currency: DEFAULTS.currency, country: DEFAULTS.country, storefrontTokenSha256: createHash("sha256").update(id).digest("hex") });
      await seedKey(db, id, ADMIN_TOKEN);
      return createApp(db);
    };
    [sourceApp, app] = await Promise.all([init(source.db, DEFAULTS.orgId, DEFAULTS.shopName), init(target.db, orgId, "CSV destination")]);
    await source.db.insert(locations).values(LOCATIONS.map((l) => ({ orgId: DEFAULTS.orgId, ...l })));
    const categories = [...new Set(categoryOf().values())];
    await source.db.insert(taxonomyCategories).values(categories.map((id) => ({ orgId: DEFAULTS.orgId, id, name: id })));

    const sourceApi = appApi(sourceApp, DEFAULTS.orgId, ADMIN_TOKEN);
    const ok: Admin["ok"] = async (method, path, body) => {
      const response = await sourceApi.call(method, path, body);
      assert.ok(response.status >= 200 && response.status < 300 && response.status !== 202, `${method} ${path} returned ${response.status}: ${response.json?.error ?? ""}`);
      return response.json;
    };
    pilot = { ...sourceApi, orgId: DEFAULTS.orgId, baseUrl: "", ok, get: (path) => ok("GET", path) };
    await defineCustomFields(pilot);
    assert.deepEqual((await importCatalogue(pilot, DEFAULTS.currency)).errors, []);
    await setCategories(pilot);
    await stockSecondLocation(pilot);
    const tees = await pilot.ok("POST", "/collections", { handle: "tees", title: "Tees", description: "Everyday tees in organic cotton and recycled fabrics." });
    await pilot.ok("PUT", `/collections/${tees.id}/rules`, {
      expectedVersion: tees.version,
      ruleSet: { appliedDisjunctively: false, rules: [{ column: "TYPE", relation: "EQUALS", condition: "Shirts" }] },
    });
    await bundle(pilot);
    await giftCard(pilot);
    await discounts(pilot);

    await pilot.ok("POST", "/customers", {
      email: "round-trip@example.com", firstName: "CSV", lastName: "Shopper", tags: ["pilot"], taxExempt: true, note: "Two-line order",
      emailMarketingConsent: { marketingState: "SUBSCRIBED" },
    });
    const stamp = "2026-01-03T12:00:00.000Z";
    await pilot.ok("POST", "/orders/import", {
      sourceIdentifier: "csv-proof-order", name: "#8123", email: "round-trip@example.com", currency: DEFAULTS.currency, processedAt: stamp,
      financialStatus: "PARTIALLY_REFUNDED", fulfillmentStatus: "PARTIAL", shippingMinor: 250, shippingTitle: "Standard", taxMinor: 100,
      taxLines: [{ title: "Sales tax", rate: 0.05, amountMinor: 100 }], discountMinor: 200, discountCodes: ["WELCOME10"], totalMinor: 3650,
      lineItems: [{ title: "Pilot tee", variantTitle: "Blue", quantity: 1, priceMinor: 1500, discountMinor: 100, taxMinor: 25 },
        { title: "Pilot cap", quantity: 2, priceMinor: 1000, discountMinor: 100, taxMinor: 75 }],
      fulfillments: [{ sourceId: "pilot-shipment", status: "success", createdAt: stamp, trackingCompany: "Test carrier", lineItems: [{ lineIndex: 0, quantity: 1 }] }],
      refunds: [{ sourceId: "pilot-refund", amountMinor: 500, createdAt: stamp }],
      transactions: [{ sourceId: "pilot-transaction", kind: "SALE", gateway: "Test gateway", status: "SUCCESS", amountMinor: 3650, currency: DEFAULTS.currency, processedAt: stamp }],
    });
  });
  after(async () => { await Promise.all([source?.drop(), target?.drop()]); });

  const download = (path: string, token = ADMIN_TOKEN) => sourceApp.request(`/admin/v1/orgs/${DEFAULTS.orgId}/${path}`, { headers: { authorization: `Bearer ${token}` } });
  const csvOf = async (res: Response) => {
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/csv/);
    assert.match(res.headers.get("content-disposition") ?? "", /^attachment/);
    return res.text();
  };

  test("each export streams a CSV attachment and uses the current list's filters", async () => {
    for (const resource of resources) await csvOf(await download(`${resource}/export.csv`));
    const orders = parseCsvRecords(await csvOf(await download("orders/export.csv?q=8123&financial_status=partially_refunded"))).records;
    assert.equal(orders.length, 2);
    assert.deepEqual(orders.map((r) => r["Lineitem name"]).sort(), ["Pilot cap", "Pilot tee - Blue"]);
    assert.equal(orders[0]["Refunded Amount"], "5.00");
    assert.deepEqual(parseCsvRecords(await csvOf(await download("customers/export.csv?marketing=unsubscribed"))).records, []);
    const stream = (await download("products/export.csv")).body!.getReader();
    const header = new TextDecoder().decode((await stream.read()).value);
    assert.match(header, /^Handle,Title,[^\r\n]+\r\n$/);
    await stream.cancel();
    const all = parseCsvRecords(await csvOf(await download("products/export.csv"))).records;
    const product = all.find((r) => r.Title)!;
    const filtered = parseCsvRecords(await csvOf(await download(`products/export.csv?q=${encodeURIComponent(product.Handle)}`))).records;
    assert.ok(filtered.length > 0 && filtered.length < all.length);
    assert.ok(filtered.every((r) => r.Handle.includes(product.Handle)));
    assert.deepEqual(parseCsvRecords(await csvOf(await download("discounts/export.csv?method=automatic&q=missing"))).records, []);
    assert.deepEqual(parseCsvRecords(await csvOf(await download("gift-cards/export.csv?status=disabled"))).records, []);
    assert.deepEqual(parseCsvRecords(await csvOf(await download("inventory/export.csv?q=does-not-match-stock"))).records, []);
  });

  test("exports with customer data respect a key's scope and its shop", async () => {
    const person = await createKey(source.db, { orgId: DEFAULTS.orgId, kind: "person", display: "CSV test owner", role: "owner" });
    const agent = await createKey(source.db, { orgId: DEFAULTS.orgId, kind: "agent", display: "CSV test agent", onBehalfOf: person.id });
    for (const resource of ["customers", "orders", "gift-cards"]) {
      assert.equal((await download(`${resource}/export.csv`, agent.key)).status, 403);
    }
    const other = await sourceApp.request(`/admin/v1/orgs/${orgId}/products/export.csv`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    assert.ok([401, 403].includes(other.status));
  });

  test("the pilot store's six exports round-trip into an empty shop", async () => {
    const files: Record<string, string> = {};
    for (const resource of resources) files[resource] = await csvOf(await download(`${resource}/export.csv`));
    // The six CSV formats do not have a collection export. Bring the scoped discount's
    // prerequisite over as the same Collection object Shopify returns in a bulk query.
    const { collection } = await pilot.get("/collections?handle=tees");
    files.collection = JSON.stringify({ __typename: "Collection", id: collection.gid, handle: collection.handle, title: collection.title,
      descriptionHtml: collection.descriptionHtml ?? collection.description, sortOrder: collection.sortOrder, ruleSet: collection.ruleSet });
    const inputs = { bulk: ["collection"], products: ["products"], customers: ["customers"], orders: ["orders"], discounts: ["discounts"], giftCards: ["gift-cards"], inventory: ["inventory"] };
    const { drafts, format } = readInputs(inputs, DEFAULTS.currency, (file) => files[file]);
    assert.deepEqual(drafts.errors, []);
    const report = await runImport(drafts, { api: appApi(app, orgId, ADMIN_TOKEN), dryRun: false, by: "round-trip test", format, record: false });
    assert.deepEqual(report.errors, []);
    assert.ok(report.items.every((item) => item.action === "create" || item.action === "unchanged"), JSON.stringify(report.counts));
    const ignored = new Set(["Customer ID", "Id", "Date Issued", "Deactivated At"]);
    const normalize = (text: string) => {
      const { headers, records } = parseCsvRecords(text);
      const columns = headers.filter((header) => !ignored.has(header));
      const rows = records.map((row) => columns.map((header) => row[header]));
      rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      return { columns, rows };
    };
    const differences: string[] = [];
    for (const resource of resources) {
      const exported = await csvOf(await app.request(`/admin/v1/orgs/${orgId}/${resource}/export.csv`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } }));
      const expected = normalize(files[resource]), actual = normalize(exported);
      if (JSON.stringify(actual.columns) !== JSON.stringify(expected.columns)) differences.push(`${resource}: different columns`);
      if (actual.rows.length !== expected.rows.length) differences.push(`${resource}: expected ${expected.rows.length} rows, got ${actual.rows.length}`);
      const fields = new Set<string>();
      for (const [i, row] of actual.rows.entries()) {
        if (!expected.rows[i]) continue;
        for (const [index, cell] of row.entries()) if (cell !== expected.rows[i][index]) fields.add(actual.columns[index]);
      }
      if (fields.size) differences.push(`${resource}: changed ${[...fields].join(", ")}`);
    }
    assert.deepEqual(differences, []);
  });
});
