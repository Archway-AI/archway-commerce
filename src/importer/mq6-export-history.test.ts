// GET /<resource>/export.csv uses the same filters as the admin lists (src/admin/list-filters.ts). Imported orders stay read-only.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { parseCsvRecords } from "./csv.ts";

let w: OrderWorld;
before(async () => { w = await orderWorld("mq6exp"); });
after(async () => { await w.done(); });

const csv = async (path: string) => {
  const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/${path}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  assert.equal(res.status, 200, path);
  return parseCsvRecords(await res.text()).records;
};
const list = async (path: string) => (await w.ok("GET", path, undefined)) as Record<string, any>;

describe("one paginated, filter-aware export", () => {
  before(async () => {
    // 25 products: more than one page of the product export (20 a page).
    for (let i = 0; i < 25; i++) {
      await w.ok("POST", "/products", {
        title: `Export item ${String(i).padStart(2, "0")}`, handle: `export-item-${String(i).padStart(2, "0")}`,
        vendor: i % 2 ? "Acme Mills" : "Other Co", productType: i % 3 ? "Shirts" : "Hats", tags: i % 5 ? ["basic"] : ["Sale", "basic"],
      }, 201);
    }
    await w.ok("POST", "/customers", { email: "vip.one@example.com", tags: ["VIP"] }, 201);
    await w.ok("POST", "/customers", { email: "plain.one@example.com", tags: ["regular"] }, 201);
  });

  test("the product list and the product export apply vendor, type and tag across every page", async () => {
    const all = await csv("products/export.csv");
    const handles = (rows: Record<string, string>[]) => [...new Set(rows.map((r) => r.Handle).filter((h) => h.startsWith("export-item-")))].sort();
    assert.equal(handles(all).length, 25, "every page of the export is read");
    for (const filter of ["vendor=acme", "type=hats", "tag=sale", "vendor=acme&type=shirts&tag=SALE"]) {
      const listed: string[] = [];
      let after: string | null = null;
      do {
        const page = await list(`/products?first=7&${filter}${after ? `&after=${after}` : ""}`);
        listed.push(...page.products.map((p: { handle: string }) => p.handle));
        after = page.pageInfo.nextCursor;
      } while (after);
      const exported = handles(await csv(`products/export.csv?${filter}`));
      assert.deepEqual(exported, listed.filter((h) => h.startsWith("export-item-")).sort(), filter);
      assert.ok(exported.length > 0 && exported.length < 25, filter);
    }
  });

  test("the customer tag filter reaches the list and the export", async () => {
    const listed = (await list("/customers?tag=vip")).customers.map((c: { email: string }) => c.email);
    assert.deepEqual(listed, ["vip.one@example.com"]);
    assert.deepEqual((await csv("customers/export.csv?tag=vip")).map((r) => r.Email), ["vip.one@example.com"]);
  });

  test("the discount status the admin shows (active, scheduled, expired) is the export's filter", async () => {
    const make = async (code: string) => (await w.ok("POST", "/discounts", { kind: "percentage", code, percentOff: 10 }, 201)) as { id: string };
    await make("RUNNING10");
    const later = await make("LATER10"), over = await make("OVER10"), off = await make("OFF10");
    const set = (id: string, clause: string) => w.t.pool.query(`update base.cm__discount_codes set ${clause} where id = $1`, [id]);
    await set(later.id, "starts_at = now() + interval '2 days'");
    await set(over.id, "starts_at = now() - interval '9 days', ends_at = now() - interval '1 day'");
    await set(off.id, "active = false");
    const codes = async (status: string) => (await csv(`discounts/export.csv?status=${status}`)).map((r) => r.Name ?? r.Code ?? r.Title).filter(Boolean).sort();
    const all = JSON.stringify(await csv("discounts/export.csv"));
    for (const code of ["RUNNING10", "LATER10", "OVER10", "OFF10"]) assert.ok(all.includes(code), code);
    assert.ok(JSON.stringify(await codes("active")).includes("RUNNING10"));
    assert.ok(!JSON.stringify(await codes("active")).match(/LATER10|OVER10|OFF10/));
    assert.deepEqual(JSON.stringify(await codes("scheduled")).match(/[A-Z]+10/g), ["LATER10"]);
    assert.deepEqual(JSON.stringify(await codes("expired")).match(/[A-Z]+10/g)?.sort(), ["OFF10", "OVER10"]);
    assert.equal((await w.admin("GET", "/discounts/export.csv?status=sometime")).status, 400);
  });

  test("the order search is one parameter: query, with q as its alias, in the list and the export", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "searchable.buyer@example.com" });
    const byQuery = (await list("/orders?query=searchable.buyer")).orders.map((o: { number: number }) => o.number);
    const byQ = (await list("/orders?q=searchable.buyer")).orders.map((o: { number: number }) => o.number);
    assert.deepEqual(byQuery, [Number(order.number)]);
    assert.deepEqual(byQ, byQuery);
    const exported = await csv("orders/export.csv?q=searchable.buyer");
    assert.deepEqual([...new Set(exported.map((r) => r.Name))], [`#${order.number}`]);
  });
});

describe("an imported order keeps its history and refuses every write", () => {
  test("its detail carries the Shopify history, its timeline reads, and comments, edits and refunds are refused", async () => {
    const imported = await w.ok("POST", "/orders/import", {
      email: "history.buyer@example.com", sourceIdentifier: "hist-1", currency: "USD", processedAt: "2026-01-01",
      financialStatus: "PAID", totalMinor: 1500, lineItems: [{ title: "Cap", quantity: 1, priceMinor: 1500 }],
    }, 201) as { id: string };
    const detail = await list(`/orders/${imported.id}`);
    const order = detail.order ?? detail;
    assert.equal(order.source, "shopify");
    assert.ok(order.shopifyHistory, "the imported Shopify history stays on the order");
    assert.equal((await w.admin("GET", `/orders/${imported.id}/timeline`)).status, 200);
    const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Hana History" });
    const comment = await w.admin("POST", `/orders/${imported.id}/comments`, { message: "looks fine" }, staff.key);
    assert.equal(comment.status, 409, JSON.stringify(comment.json));
    assert.equal((await w.admin("PATCH", `/orders/${imported.id}`, { tags: ["edited"] })).status, 409);
    assert.equal((await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 100, reason: "test" })).status, 409);
    const stored = (await w.t.pool.query("select count(*)::int as n from base.cm__order_comments where order_id = $1", [imported.id])).rows[0].n;
    assert.equal(stored, 0);
  });
});
