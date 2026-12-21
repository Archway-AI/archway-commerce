// Cross-page server-side sorting tests for GET /orders with 25 orders (> 1 page of 20).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUIDv7 } from "node:crypto";
import { orders } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("admin REST orders cross-page server-side sorting (25 orders)", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("adminparity1_ordsort");
    const baseMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    // Insert 25 orders directly with non-monotonic totals, emails, and dates so cross-page sort differs from order-number order.
    const rows = Array.from({ length: 25 }, (_, i) => {
      const n = 1001 + i;
      const total = BigInt(((i * 7) % 25 + 1) * 1000); // $10..$250 permuted across numbers
      const letter = String.fromCharCode(97 + ((i * 11) % 25)); // a..y permuted
      const at = new Date(baseMs + ((i * 13) % 25) * 3_600_000); // timestamps permuted
      return {
        orgId: w.shop.orgId,
        id: randomUUIDv7(),
        legacyId: BigInt(9_000_000 + i),
        number: n,
        email: `${letter}-buyer-${n}@example.com`,
        currency: "USD",
        subtotalMinor: total,
        discountMinor: 0n,
        shippingMinor: 0n,
        taxMinor: 0n,
        totalMinor: total,
        capturedMinor: total,
        refundedMinor: 0n,
        stripeAmountTotalMinor: total,
        stripeCheckoutSessionId: `cs_test_sort_${n}`,
        financialStatus: "paid" as const,
        fulfillmentStatus: "unfulfilled" as const,
        status: "open" as const,
        placedAt: at,
        createdAt: at,
        updatedAt: at,
      };
    });
    await w.t.db.insert(orders).values(rows);
  });

  after(async () => {
    await w.done();
  });

  async function collectAll(sort?: string) {
    type Row = { id: string; number: number; email: string; created: string; totals: { totalMinor: string } };
    const collected: Row[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs = new URLSearchParams({ limit: "20" });
      if (sort) qs.set("sort", sort);
      if (cursor) qs.set("cursor", cursor);
      const res = await w.ok("GET", `/orders?${qs.toString()}`, undefined);
      const batch = res.orders as Row[];
      collected.push(...batch);
      cursor = (res.pageInfo as { nextCursor: string | null }).nextCursor;
      pages += 1;
      assert.ok(pages <= 5, "pagination must terminate");
    } while (cursor);
    assert.equal(pages, 2, "25 orders with limit=20 must span 2 pages");
    assert.equal(collected.length, 25, "must return all 25 orders with no skips");
    assert.equal(new Set(collected.map((o) => o.id)).size, 25, "must return no duplicate orders across pages");
    return collected;
  }

  test("sorts globally across pages by total_desc and total_asc", async () => {
    const descRows = await collectAll("total_desc");
    for (let i = 1; i < descRows.length; i++) {
      const prev = Number(descRows[i - 1]!.totals.totalMinor);
      const cur = Number(descRows[i]!.totals.totalMinor);
      assert.ok(prev >= cur, `total_desc violated at index ${i}: ${prev} < ${cur}`);
    }
    assert.equal(descRows[0]!.totals.totalMinor, "25000");
    assert.equal(descRows[24]!.totals.totalMinor, "1000");

    const ascRows = await collectAll("total_asc");
    for (let i = 1; i < ascRows.length; i++) {
      const prev = Number(ascRows[i - 1]!.totals.totalMinor);
      const cur = Number(ascRows[i]!.totals.totalMinor);
      assert.ok(prev <= cur, `total_asc violated at index ${i}: ${prev} > ${cur}`);
    }
    assert.equal(ascRows[0]!.totals.totalMinor, "1000");
    assert.equal(ascRows[24]!.totals.totalMinor, "25000");
  });

  test("sorts globally across pages by order_asc, order_desc, date_asc, date_desc, customer_asc, customer_desc", async () => {
    const orderAsc = await collectAll("order_asc");
    assert.deepEqual(orderAsc.map((o) => o.number), Array.from({ length: 25 }, (_, i) => 1001 + i));

    const orderDesc = await collectAll("order_desc");
    assert.deepEqual(orderDesc.map((o) => o.number), Array.from({ length: 25 }, (_, i) => 1025 - i));

    const dateAsc = await collectAll("date_asc");
    for (let i = 1; i < dateAsc.length; i++) {
      assert.ok(Date.parse(dateAsc[i - 1]!.created) <= Date.parse(dateAsc[i]!.created));
    }

    const dateDesc = await collectAll("date_desc");
    for (let i = 1; i < dateDesc.length; i++) {
      assert.ok(Date.parse(dateDesc[i - 1]!.created) >= Date.parse(dateDesc[i]!.created));
    }

    const custAsc = await collectAll("customer_asc");
    for (let i = 1; i < custAsc.length; i++) {
      assert.ok(custAsc[i - 1]!.email.localeCompare(custAsc[i]!.email) <= 0);
    }

    const custDesc = await collectAll("customer_desc");
    for (let i = 1; i < custDesc.length; i++) {
      assert.ok(custDesc[i - 1]!.email.localeCompare(custDesc[i]!.email) >= 0);
    }
  });

  test("rejects a cursor made under another sort with 400, the default sort's cursor included", async () => {
    const first = await w.ok("GET", "/orders?limit=3", undefined);
    const defaultCursor = (first.pageInfo as { nextCursor: string }).nextCursor;
    for (const sort of ["date_asc", "total_asc", "total_desc", "order_asc", "customer_asc"]) {
      const res = await w.admin("GET", `/orders?limit=3&sort=${sort}&cursor=${defaultCursor}`);
      assert.equal(res.status, 400, `the default sort's cursor must be refused under ${sort}`);
    }
    const totalFirst = await w.ok("GET", "/orders?limit=3&sort=total_asc", undefined);
    const totalCursor = (totalFirst.pageInfo as { nextCursor: string }).nextCursor;
    assert.equal((await w.admin("GET", `/orders?limit=3&cursor=${totalCursor}`)).status, 400, "a total_asc cursor must be refused under the default sort");
    assert.equal((await w.admin("GET", `/orders?limit=3&sort=date_desc&cursor=${defaultCursor}`)).status, 200);
  });

  test("refuses the customer sort to an agent key without customer_pii instead of quietly sorting by order number", async () => {
    const person = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", display: "Owner", role: "owner" });
    const agent = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Agent", onBehalfOf: person.id });
    for (const sort of ["customer_asc", "customer_desc"]) {
      const res = await w.admin("GET", `/orders?limit=3&sort=${sort}`, undefined, agent.key);
      assert.equal(res.status, 400, `${sort} must be refused to a reader who may not read customers' names`);
    }
    assert.equal((await w.admin("GET", "/orders?limit=3&sort=total_asc", undefined, agent.key)).status, 200);
  });

  test("rejects an unknown sort value with 400", async () => {
    const bad = await w.admin("GET", "/orders?sort=bogus");
    assert.equal(bad.status, 400);
  });
});

// Orders with no email and no customer (db/0033 made both nullable) must still appear exactly once on every sort and page size.
describe("admin REST orders paging with orders that have no email and no customer", () => {
  let w: OrderWorld;
  const SORTS = ["customer_asc", "customer_desc", "date_asc", "date_desc", "total_asc", "total_desc", "order_asc", "order_desc"] as const;

  before(async () => {
    w = await orderWorld("adminfix1_ordsort_null");
    const baseMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const rows = Array.from({ length: 25 }, (_, i) => {
      const n = 2001 + i;
      const total = BigInt(((i * 7) % 25 + 1) * 1000);
      const letter = String.fromCharCode(97 + ((i * 11) % 25));
      const at = new Date(baseMs + ((i * 13) % 25) * 3_600_000);
      return {
        orgId: w.shop.orgId, id: randomUUIDv7(), legacyId: BigInt(9_100_000 + i), number: n,
        email: i % 5 === 4 ? null : `${letter}-buyer-${n}@example.com`,
        currency: "USD", subtotalMinor: total, discountMinor: 0n, shippingMinor: 0n, taxMinor: 0n, totalMinor: total, capturedMinor: total,
        refundedMinor: 0n, stripeAmountTotalMinor: total, stripeCheckoutSessionId: `cs_test_sort_null_${n}`,
        financialStatus: "paid" as const, fulfillmentStatus: "unfulfilled" as const, status: "open" as const, placedAt: at, createdAt: at, updatedAt: at,
      };
    });
    await w.t.db.insert(orders).values(rows);
  });

  after(async () => {
    await w.done();
  });

  async function pageThrough(sort: string, limit: number) {
    const numbers: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs = new URLSearchParams({ limit: String(limit), sort });
      if (cursor) qs.set("cursor", cursor);
      const res = await w.ok("GET", `/orders?${qs.toString()}`, undefined);
      numbers.push(...(res.orders as { number: number }[]).map((o) => o.number));
      cursor = (res.pageInfo as { nextCursor: string | null }).nextCursor;
      assert.ok(++pages <= 25, "pagination must terminate");
    } while (cursor);
    return numbers;
  }

  for (const sort of SORTS) {
    test(`${sort} returns every order exactly once, in the same order at page sizes 3, 7 and 20`, async () => {
      const [three, seven, twenty] = [await pageThrough(sort, 3), await pageThrough(sort, 7), await pageThrough(sort, 20)];
      assert.deepEqual([...three].sort((a, b) => a - b), Array.from({ length: 25 }, (_, i) => 2001 + i), `${sort} at page size 3 must return all 25 orders once`);
      assert.deepEqual(seven, three, `${sort}: page size 7 must give the same order as page size 3`);
      assert.deepEqual(twenty, three, `${sort}: page size 20 must give the same order as page size 3`);
    });
  }

  test("customer_asc puts orders with no customer first and the rest by email", async () => {
    const numbers = await pageThrough("customer_asc", 7);
    const nulls = Array.from({ length: 5 }, (_, k) => 2001 + k * 5 + 4);
    assert.deepEqual(numbers.slice(0, 5), nulls);
    assert.deepEqual((await pageThrough("customer_desc", 7)).slice(-5), [...nulls].reverse());
  });
});
