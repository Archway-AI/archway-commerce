// Cross-page server-side search, filter, and sort tests for GET /collections with 25 collections (> 1 page of 20).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { randomUUIDv7 } from "node:crypto";
import { collectionProducts, collections, products } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("admin REST collections server-side search, filter, and sort (25 collections)", () => {
  let w: OrderWorld;

  before(async () => {
    w = await orderWorld("adminparity2_collist");
    const baseMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    // Seed 5 extra products so collections can have distinct non-monotonic product counts (0..5).
    const prodIds: string[] = [];
    for (let p = 0; p < 5; p++) {
      const pid = randomUUIDv7();
      prodIds.push(pid);
      await w.t.db.insert(products).values({
        orgId: w.shop.orgId,
        id: pid,
        legacyId: BigInt(8_100_000 + p),
        handle: `colsort-prod-${p}`,
        title: `ColSort Prod ${p}`,
        status: "active",
      });
    }

    // Seed 25 collections with permuted titles, kinds (smart/manual), publishedAt (published/scheduled), updatedAt, and product counts.
    // Index 24 (past page 1 in id order) has a unique title "Zebra Beacon Past Page One" to prove search runs before paging.
    const future = new Date(Date.now() + 7 * 86_400_000);
    const colRows: (typeof collections.$inferInsert)[] = [];
    const membershipRows: (typeof collectionProducts.$inferInsert)[] = [];

    for (let i = 0; i < 25; i++) {
      const id = randomUUIDv7();
      const letter = String.fromCharCode(65 + ((i * 7) % 25)); // A..Y permuted
      const title = i === 24 ? "Zebra Beacon Past Page One" : `${letter} Collection ${String(i + 1).padStart(2, "0")}`;
      const isSmart = i % 3 === 0;
      const isScheduled = i % 5 === 0;
      const updatedAt = new Date(baseMs + ((i * 11) % 25) * 3_600_000);
      colRows.push({
        orgId: w.shop.orgId,
        id,
        legacyId: BigInt(8_200_000 + i),
        handle: `col-sort-${i + 1}`,
        title,
        sortOrder: "manual",
        ruleSet: isSmart ? { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "EQUALS", condition: "promo" }] } : null,
        publishedAt: isScheduled ? future : null,
        createdAt: updatedAt,
        updatedAt,
      });
      const count = (i * 2) % 6; // 0..5 products permuted
      for (let k = 0; k < count && k < prodIds.length; k++) {
        membershipRows.push({
          orgId: w.shop.orgId,
          collectionId: id,
          productId: prodIds[k]!,
          position: k,
        });
      }
    }
    await w.t.db.insert(collections).values(colRows);
    if (membershipRows.length > 0) await w.t.db.insert(collectionProducts).values(membershipRows);
  });

  after(async () => {
    await w.done();
  });

  type Row = { id: string; handle: string; title: string; kind: "manual" | "smart"; productsCount: number; updatedAt: string; publishedAt: string | null };

  async function collectAll(extra: Record<string, string> = {}) {
    const collected: Row[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs = new URLSearchParams({ first: "20", ...extra });
      if (cursor) qs.set("after", cursor);
      const res = await w.ok("GET", `/collections?${qs.toString()}`, undefined);
      const batch = res.collections as Row[];
      collected.push(...batch);
      cursor = (res.pageInfo as { nextCursor: string | null }).nextCursor;
      pages += 1;
      assert.ok(pages <= 5, "pagination must terminate");
    } while (cursor);
    assert.equal(new Set(collected.map((c) => c.id)).size, collected.length, "must return no duplicate collections across pages");
    return { collected, pages };
  }

  test("finds a match past page one before paging", async () => {
    const res = await w.ok("GET", "/collections?first=20&q=Beacon%20Past%20Page%20One", undefined);
    const items = res.collections as Row[];
    assert.equal(items.length, 1);
    assert.equal(items[0]!.title, "Zebra Beacon Past Page One");
    assert.equal((res.pageInfo as { nextCursor: string | null }).nextCursor, null);
  });

  test("filters by kind (smart/manual) and status (published/scheduled) before paging", async () => {
    const smart = await collectAll({ kind: "smart" });
    assert.equal(smart.collected.length, 9);
    assert.ok(smart.collected.every((c) => c.kind === "smart"));

    const manual = await collectAll({ kind: "manual" });
    assert.equal(manual.collected.length, 16);
    assert.ok(manual.collected.every((c) => c.kind === "manual"));

    const scheduled = await collectAll({ status: "scheduled" });
    assert.equal(scheduled.collected.length, 5);
    assert.ok(scheduled.collected.every((c) => c.publishedAt !== null));

    const published = await collectAll({ status: "published" });
    assert.equal(published.collected.length, 20);
  });

  test("sorts globally across pages by title_asc, title_desc, products_desc, products_asc, updated_desc, updated_asc", async () => {
    const titleAsc = await collectAll({ sort: "title_asc" });
    assert.equal(titleAsc.pages, 2);
    assert.equal(titleAsc.collected.length, 25);
    for (let i = 1; i < titleAsc.collected.length; i++) {
      assert.ok(
        titleAsc.collected[i - 1]!.title.toLowerCase() <= titleAsc.collected[i]!.title.toLowerCase(),
        `title_asc violated at ${i}: ${titleAsc.collected[i - 1]!.title} > ${titleAsc.collected[i]!.title}`,
      );
    }
    assert.equal(titleAsc.collected[24]!.title, "Zebra Beacon Past Page One");

    const titleDesc = await collectAll({ sort: "title_desc" });
    assert.equal(titleDesc.pages, 2);
    assert.equal(titleDesc.collected.length, 25);
    assert.equal(titleDesc.collected[0]!.title, "Zebra Beacon Past Page One");
    for (let i = 1; i < titleDesc.collected.length; i++) {
      assert.ok(
        titleDesc.collected[i - 1]!.title.toLowerCase() >= titleDesc.collected[i]!.title.toLowerCase(),
        `title_desc violated at ${i}: ${titleDesc.collected[i - 1]!.title} < ${titleDesc.collected[i]!.title}`,
      );
    }

    const prodDesc = await collectAll({ sort: "products_desc" });
    assert.equal(prodDesc.collected.length, 25);
    for (let i = 1; i < prodDesc.collected.length; i++) {
      assert.ok(prodDesc.collected[i - 1]!.productsCount >= prodDesc.collected[i]!.productsCount);
    }

    const prodAsc = await collectAll({ sort: "products_asc" });
    assert.equal(prodAsc.collected.length, 25);
    for (let i = 1; i < prodAsc.collected.length; i++) {
      assert.ok(prodAsc.collected[i - 1]!.productsCount <= prodAsc.collected[i]!.productsCount);
    }

    const updDesc = await collectAll({ sort: "updated_desc" });
    assert.equal(updDesc.collected.length, 25);
    for (let i = 1; i < updDesc.collected.length; i++) {
      assert.ok(Date.parse(updDesc.collected[i - 1]!.updatedAt) >= Date.parse(updDesc.collected[i]!.updatedAt));
    }

    const updAsc = await collectAll({ sort: "updated_asc" });
    assert.equal(updAsc.collected.length, 25);
    for (let i = 1; i < updAsc.collected.length; i++) {
      assert.ok(Date.parse(updAsc.collected[i - 1]!.updatedAt) <= Date.parse(updAsc.collected[i]!.updatedAt));
    }
  });

  test("rejects unknown sort, kind, or status values with 400", async () => {
    assert.equal((await w.admin("GET", "/collections?sort=bogus")).status, 400);
    assert.equal((await w.admin("GET", "/collections?kind=bogus")).status, 400);
    assert.equal((await w.admin("GET", "/collections?status=bogus")).status, 400);
  });
});
