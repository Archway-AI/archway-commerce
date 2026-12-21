import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq, sql } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { ADMIN_TOKEN } from "../content/test-support.ts";
import { shops } from "../db/schema.ts";
import { seedKey } from "../governance/test-support.ts";
import { createApp } from "../server.ts";
import { appApi } from "./api.ts";
import { parseCsvRecords } from "./csv.ts";
import { readInputs } from "./files.ts";
import { runImport } from "./run.ts";

describe("customer spend in the destination shop currency", () => {
  let fixture: Awaited<ReturnType<typeof testDatabase>>;
  let orgId: string;
  let app: Awaited<ReturnType<typeof createApp>>;
  let api: ReturnType<typeof appApi>;
  before(async () => {
    fixture = await testDatabase("spend");
    ({ orgId } = await seedShop(fixture.db));
    await fixture.db.update(shops).set({ currency: "USD" }).where(eq(shops.orgId, orgId));
    await seedKey(fixture.db, orgId, ADMIN_TOKEN);
    app = await createApp(fixture.db);
    api = appApi(app, orgId, ADMIN_TOKEN);
  });
  after(async () => { await fixture?.drop(); });

  const importOrder = async (email: string) => {
    const result = await api.call("POST", "/orders/import", {
      email, sourceIdentifier: email.split("@")[0], currency: "CAD", processedAt: "2026-01-01",
      financialStatus: "PARTIALLY_REFUNDED", totalMinor: 3379,
      lineItems: [{ title: "Cap", quantity: 1, priceMinor: 3379 }],
      refunds: [{ sourceId: email.split("@")[0], amountMinor: 136 }],
    });
    assert.equal(result.status, 201);
    return result.json.id as string;
  };
  const summary = async (email: string) => {
    const list = await api.call("GET", `/customers?q=${encodeURIComponent(email)}&includeStats=true`);
    assert.equal(list.status, 200);
    assert.equal(list.json.customers.length, 1);
    const csv = await app.request(`/admin/v1/orgs/${orgId}/customers/export.csv?q=${encodeURIComponent(email)}`, {
      headers: { authorization: `Bearer ${ADMIN_TOKEN}` },
    });
    assert.equal(csv.status, 200);
    const rows = parseCsvRecords(await csv.text()).records;
    assert.equal(rows.length, 1);
    return { count: list.json.customers[0].ordersCount, minor: list.json.customers[0].totalSpentMinor, csv: rows[0]["Total Spent"] };
  };
  test("a foreign historical order without an exchange rate flags the row and leaves lifetime spend unknown", async () => {
    const email = "historical@example.test";
    await importOrder(email);
    assert.deepEqual(await summary(email), { count: 1, minor: null, csv: "" });
    const local = await api.call("POST", "/orders/import", {
      email, sourceIdentifier: "domestic", currency: "USD", processedAt: "2026-01-02",
      financialStatus: "PAID", totalMinor: 500, lineItems: [{ title: "Cap", quantity: 1, priceMinor: 500 }],
    });
    assert.equal(local.status, 201);
    assert.deepEqual(await summary(email), { count: 2, minor: null, csv: "" });
    const { drafts } = readInputs({ orders: ["orders.csv"] }, "USD", () =>
      "Name,Lineitem name,Lineitem quantity,Lineitem price,Total,Financial Status,Currency,Created at\n#100,Cap,1,33.79,33.79,paid,CAD,2026-01-01");
    assert.deepEqual(drafts.errors, []);
    const preview = await runImport(drafts, { api, dryRun: true, by: "preview", shopCurrency: "USD" });
    assert.deepEqual(preview.errors, []);
    assert.match(preview.items[0].warnings?.join(" ") ?? "", /exchange rate/i);
  });
  test("a CAD 33.79 capture and CAD 1.36 refund use the frozen USD 24.85 order value", async () => {
    const email = "market@example.test";
    const id = await importOrder(email);
    // These fields come from the MKT migration at integration.
    await fixture.db.execute(sql`alter table base.cm__orders
      add column if not exists shop_currency char(3), add column if not exists shop_total_minor bigint,
      add column if not exists shop_subtotal_minor bigint, add column if not exists shop_tax_minor bigint,
      add column if not exists shop_discount_minor bigint, add column if not exists shop_shipping_minor bigint`);
    await fixture.db.execute(sql`update base.cm__orders set shop_currency='USD', shop_total_minor=2485,
      shop_subtotal_minor=2485, shop_tax_minor=0, shop_discount_minor=0, shop_shipping_minor=0
      where org_id=${orgId} and id=${id}`);
    assert.deepEqual(await summary(email), { count: 1, minor: "2385", csv: "23.85" });
  });
});
