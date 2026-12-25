// SCALE-DISCOUNT-USES1 (db/0878): high-concurrency discount code contention, shard rollup, rolling-upgrade fallback,
// and admin lifecycle linearization under PostgreSQL 18.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { deleteDiscount, getDiscount, listDiscounts, updateDiscount } from "../admin/pricing.ts";
import { discountInput } from "../admin/pricing-input.ts";
import { writeCart } from "../cart/cart.ts";
import { countCodeUse, discountUseShard } from "../cart/store.ts";
import { withTx } from "../db/client.ts";
import { runMigrationFile } from "../db/migration-sql.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, discountCodes, discountCodeUseShards, inventoryAdjustments, inventoryLevels, products, variants } from "../db/schema.ts";
import { loadShopSettings, withShopSettings } from "../shop/settings.ts";
import { checkInvariants, formatViolations } from "./invariants.ts";
import { ensureOrder, type SessionLike } from "./orders.ts";
import { releaseCheckout } from "./release.ts";
import { startCheckout } from "./start.ts";
import { FakeStripe, fakeDeps, seedShop, sessionObject, testDatabase, usedCount } from "./test-support.ts";

describe("SCALE-DISCOUNT-USES1: sharded uncapped discount code uses (db/0878)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;

  before(async () => { t = await testDatabase("disc_scale"); });
  after(async () => { await t.drop(); });

  async function setupShop(skuCount = 8) {
    const shop = await seedShop(t.db, { stockA: 1000, stockB: 1000 });
    const { orgId, locationId } = shop;
    return withOrg(orgId, async () => {
      const [prod] = await t.db.select({ id: products.id }).from(products).where(eq(products.orgId, orgId));
      const variantGids = [shop.A.gid, shop.B.gid];
      for (let i = 2; i < skuCount; i++) {
        const vid = randomUUIDv7();
        const legacyId = 800000n + BigInt(i);
        await t.db.insert(variants).values({
          orgId, id: vid, productId: prod.id, legacyId, title: `V${i}`, sku: `V${i}`,
          priceMinor: 2000n, currency: "CAD", inventoryTracked: true, requiresShipping: true, taxable: true, position: i,
        });
        await t.db.insert(inventoryLevels).values({ orgId, variantId: vid, locationId, onHand: 1000 });
        await t.db.insert(inventoryAdjustments).values({ orgId, id: randomUUIDv7(), variantId: vid, locationId, onHandDelta: 1000, reason: "seed" });
        variantGids.push(`gid://shopify/ProductVariant/${legacyId}`);
      }
      const stripe = new FakeStripe();
      const deps = fakeDeps(stripe) as Parameters<typeof startCheckout>[1];
      const settings = await loadShopSettings(t.db, orgId);
      return { shop, stripe, deps, settings, variantGids };
    });
  }

  test("db/0878 replays idempotently against an already-migrated database", async () => {
    const client = await t.pool.connect();
    try {
      await runMigrationFile(client, readFileSync(new URL("../../db/0878_discount_code_use_shards.sql", import.meta.url), "utf8"));
    } finally {
      client.release();
    }
  });

  test("64 concurrent uncapped SAVE10 checkouts spread across shards without mutating cm__discount_codes", async () => {
    const { shop, deps, settings, variantGids, stripe } = await setupShop(16);
    const { orgId } = shop;
    await withOrg(orgId, async () => {
      const carts: { token: string; key: string; email: string }[] = [];
      for (let i = 0; i < 64; i++) {
        const made = await writeCart(shop.ctx, {
          kind: "create",
          input: { lines: [{ merchandiseId: variantGids[i % variantGids.length], quantity: 1 }], discountCodes: ["SAVE10"], buyerIdentity: { email: `u${i}@example.com` } },
        });
        assert.deepEqual(made.userErrors, []);
        carts.push({ ...made.cart!.credentials, email: `u${i}@example.com` });
      }

      const deadlocksBefore = Number((await t.pool.query("select deadlocks from pg_stat_database where datname = current_database()")).rows[0].deadlocks);
      const opened = await Promise.all(carts.map((c) =>
        withShopSettings(orgId, settings, () => startCheckout(t.db, deps, c.token, c.key)),
      ));
      assert.equal(opened.filter((o) => o.kind === "page").length, 64);

      // Master row stays untouched: version 1 and base used_count 0, while shards hold all 64 uses across multiple buckets.
      const [save10] = await t.db.select().from(discountCodes).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.code, "SAVE10")));
      assert.equal(save10.usedCount, 0);
      assert.equal(save10.version, 1);

      const shards = await t.db.select().from(discountCodeUseShards).where(and(eq(discountCodeUseShards.orgId, orgId), eq(discountCodeUseShards.discountId, save10.id)));
      assert.ok(shards.length >= 16, `expected uses spread across many shards, got ${shards.length}`);
      assert.equal(shards.reduce((sum, s) => sum + s.usedCount, 0), 64);
      assert.equal(await usedCount(t.db, orgId, "SAVE10"), 64);
      assert.equal((await getDiscount(t.db, orgId, save10.id)).usedCount, 64);
      assert.equal((await listDiscounts(t.db, orgId)).discounts.find((d) => d.id === save10.id)?.usedCount, 64);

      // Complete half and expire half concurrently: uses drop cleanly from 64 to 32.
      const checkoutsOpened = opened.map((o) => (o as Extract<typeof o, { kind: "page" }>).checkout);
      await Promise.all(checkoutsOpened.map((c, i) => {
        if (i % 2 === 0) {
          const sessionId = [...stripe.sessions.entries()].find(([, s]) => s.params.metadata?.checkout_id === c.checkoutId)![0];
          const session = sessionObject({
            checkoutId: c.checkoutId, orgId, sessionId, amountTotal: Number(c.totalMinor), currency: "cad",
            paymentStatus: "paid", email: carts[i].email, paymentIntent: `pi_s_${i}`,
          }) as unknown as SessionLike;
          return withTx(t.db, (tx) => ensureOrder(tx, { orgId, eventId: `evt_s_${i}`, now: new Date() }, session, { livemode: false }), { orgId });
        }
        return withTx(t.db, (tx) => releaseCheckout(tx, orgId, c.checkoutId), { orgId });
      }));

      assert.equal(await usedCount(t.db, orgId, "SAVE10"), 32);
      const deadlocksAfter = Number((await t.pool.query("select deadlocks from pg_stat_database where datname = current_database()")).rows[0].deadlocks);
      assert.equal(deadlocksAfter, deadlocksBefore);
    });
    const violations = await checkInvariants(t.pool);
    assert.deepEqual(violations, [], formatViolations(violations));
  });

  test("64 concurrent capped LIMITED16 checkouts enforce exact cap with zero shard rows", async () => {
    const { shop, deps, settings, variantGids } = await setupShop(8);
    const { orgId } = shop;
    await withOrg(orgId, async () => {
      const limitedId = randomUUIDv7();
      await t.db.insert(discountCodes).values({
        orgId, id: limitedId, code: "LIMITED16", kind: "percentage", percentOff: "10.00", usageLimit: 16,
      });
      const carts: { token: string; key: string }[] = [];
      for (let i = 0; i < 64; i++) {
        const made = await writeCart(shop.ctx, {
          kind: "create",
          input: { lines: [{ merchandiseId: variantGids[i % variantGids.length], quantity: 1 }], discountCodes: ["LIMITED16"], buyerIdentity: { email: `cap${i}@example.com` } },
        });
        assert.deepEqual(made.userErrors, []);
        carts.push(made.cart!.credentials);
      }

      const settled = await Promise.allSettled(carts.map((c) =>
        withShopSettings(orgId, settings, () => startCheckout(t.db, deps, c.token, c.key)),
      ));
      const opened = settled.flatMap((r) => (r.status === "fulfilled" && r.value.kind === "page" ? [r.value.checkout] : []));
      const refused = settled.filter((r) => r.status === "rejected" && (r.reason as { reason?: string })?.reason === "discount_unavailable").length;
      const discounted = opened.filter((c) => c.discountCodes.includes("LIMITED16"));
      const fullPrice = opened.filter((c) => c.discountCodes.length === 0 && c.discountMinor === 0n);
      assert.equal(discounted.length, 16, "exact cap must be used without overshooting or undershooting");
      assert.equal(discounted.length + fullPrice.length + refused, 64, "every non-discounted checkout is either full price or refused");
      assert.ok(discounted.every((c) => c.discountMinor === c.subtotalMinor / 10n));

      const [row] = await t.db.select().from(discountCodes).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.id, limitedId)));
      assert.equal(row.usedCount, 16);
      const shards = await t.db.select().from(discountCodeUseShards).where(and(eq(discountCodeUseShards.orgId, orgId), eq(discountCodeUseShards.discountId, limitedId)));
      assert.equal(shards.length, 0);
    });
    const violations = await checkInvariants(t.pool);
    assert.deepEqual(violations, [], formatViolations(violations));
  });

  test("updateDiscount rolls up sharded uses when setting a usageLimit and linearizes against concurrent checkouts", async () => {
    const { shop, deps, settings, variantGids } = await setupShop(8);
    const { orgId } = shop;
    await withOrg(orgId, async () => {
      const promoId = randomUUIDv7();
      await t.db.insert(discountCodes).values({
        orgId, id: promoId, code: "TRANSIT10", kind: "percentage", percentOff: "10.00", usageLimit: null,
      });

      // Open 10 uncapped checkouts spread across shards.
      for (let i = 0; i < 10; i++) {
        const made = await writeCart(shop.ctx, {
          kind: "create",
          input: { lines: [{ merchandiseId: variantGids[i % variantGids.length], quantity: 1 }], discountCodes: ["TRANSIT10"], buyerIdentity: { email: `tr${i}@example.com` } },
        });
        assert.deepEqual(made.userErrors, []);
        await withShopSettings(orgId, settings, () => startCheckout(t.db, deps, made.cart!.credentials.token, made.cart!.credentials.key));
      }
      assert.equal(await usedCount(t.db, orgId, "TRANSIT10"), 10);

      // Setting a limit below the 10 sharded uses fails and leaves shards intact.
      await assert.rejects(
        withTx(t.db, (tx) => updateDiscount(tx, orgId, promoId, 1, discountInput({ usageLimit: 9 })), { orgId }),
        /below the 10 uses already counted/,
      );
      assert.equal(await usedCount(t.db, orgId, "TRANSIT10"), 10);

      // Race setting usageLimit=12 against 12 concurrent checkouts trying to open on TRANSIT10.
      const racingCarts: { token: string; key: string }[] = [];
      for (let i = 0; i < 12; i++) {
        const made = await writeCart(shop.ctx, {
          kind: "create",
          input: { lines: [{ merchandiseId: variantGids[i % variantGids.length], quantity: 1 }], discountCodes: ["TRANSIT10"], buyerIdentity: { email: `race_tr${i}@example.com` } },
        });
        assert.deepEqual(made.userErrors, []);
        racingCarts.push(made.cart!.credentials);
      }

      const [patchRes, ...checkoutRes] = await Promise.allSettled([
        withTx(t.db, (tx) => updateDiscount(tx, orgId, promoId, 1, discountInput({ usageLimit: 12 })), { orgId }),
        ...racingCarts.map((c) => withShopSettings(orgId, settings, () => startCheckout(t.db, deps, c.token, c.key))),
      ]);
      // Either updateDiscount landed before 2+ checkouts (so patch succeeded and total <= 12) or 3+ checkouts beat it (so patch threw 409).
      if (patchRes.status === "fulfilled") {
        const [row] = await t.db.select().from(discountCodes).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.id, promoId)));
        assert.equal(row.usageLimit, 12);
        assert.ok(row.usedCount <= 12, `over-redeemed after transition: ${row.usedCount}`);
        const remainingShards = await t.db.select().from(discountCodeUseShards).where(and(eq(discountCodeUseShards.orgId, orgId), eq(discountCodeUseShards.discountId, promoId)));
        assert.equal(remainingShards.length, 0, "capped code must have 0 shard rows");
      } else {
        assert.match(String(patchRes.reason), /below the \d+ uses already counted/);
        const succeeded = checkoutRes.filter((r) => r.status === "fulfilled").length;
        assert.equal(await usedCount(t.db, orgId, "TRANSIT10"), 10 + succeeded);
      }
    });
    const violations = await checkInvariants(t.pool);
    assert.deepEqual(violations, [], formatViolations(violations));
  });

  test("rolling upgrade fallback: pre-0878 use stored in cm__discount_codes.used_count decrements cleanly on release", async () => {
    const { shop, deps, settings } = await setupShop(2);
    const { orgId } = shop;
    await withOrg(orgId, async () => {
      const made = await writeCart(shop.ctx, {
        kind: "create",
        input: { lines: [{ merchandiseId: shop.A.gid, quantity: 1 }], discountCodes: ["SAVE10"], buyerIdentity: { email: "legacy@example.com" } },
      });
      const started = await withShopSettings(orgId, settings, () => startCheckout(t.db, deps, made.cart!.credentials.token, made.cart!.credentials.key));
      assert.equal(started.kind, "page");

      // Simulate a checkout opened before db/0878: move its count from the shard back onto cm__discount_codes.used_count.
      const [save10] = await t.db.select().from(discountCodes).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.code, "SAVE10")));
      await t.db.delete(discountCodeUseShards).where(and(eq(discountCodeUseShards.orgId, orgId), eq(discountCodeUseShards.discountId, save10.id)));
      await t.db.update(discountCodes).set({ usedCount: 1 }).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.id, save10.id)));

      // Release must fall back to cm__discount_codes.used_count and decrement 1 -> 0.
      const released = await withTx(t.db, (tx) => releaseCheckout(tx, orgId, started.checkout.checkoutId), { orgId });
      assert.equal(released, true);
      const [afterRow] = await t.db.select().from(discountCodes).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.id, save10.id)));
      assert.equal(afterRow.usedCount, 0);
    });
    const violations = await checkInvariants(t.pool);
    assert.deepEqual(violations, [], formatViolations(violations));
  });

  test("deleteDiscount cleans up zero-count shard rows and linearizes against concurrent uncapped checkout", async () => {
    const { shop, deps, settings } = await setupShop(2);
    const { orgId } = shop;
    await withOrg(orgId, async () => {
      const promoId = randomUUIDv7();
      await t.db.insert(discountCodes).values({
        orgId, id: promoId, code: "TEMP10", kind: "percentage", percentOff: "10.00", usageLimit: null,
      });

      // Open and expire a checkout so a 0-count shard row exists.
      const firstCart = await writeCart(shop.ctx, {
        kind: "create",
        input: { lines: [{ merchandiseId: shop.A.gid, quantity: 1 }], discountCodes: ["TEMP10"], buyerIdentity: { email: "tmp1@example.com" } },
      });
      const first = await withShopSettings(orgId, settings, () => startCheckout(t.db, deps, firstCart.cart!.credentials.token, firstCart.cart!.credentials.key));
      assert.equal(first.kind, "page");
      await withTx(t.db, (tx) => releaseCheckout(tx, orgId, first.checkout.checkoutId), { orgId });

      // Create a second cart that prices TEMP10 as valid, then race deleteDiscount (held uncommitted) vs startCheckout.
      const secondCart = await writeCart(shop.ctx, {
        kind: "create",
        input: { lines: [{ merchandiseId: shop.A.gid, quantity: 1 }], discountCodes: ["TEMP10"], buyerIdentity: { email: "tmp2@example.com" } },
      });
      let checkoutPromise!: Promise<unknown>;
      await withTx(t.db, async (tx) => {
        const deleted = await deleteDiscount(tx, orgId, promoId, 1);
        assert.equal(deleted.deleted, true);
        const { rows: [me] } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        checkoutPromise = withShopSettings(orgId, settings, () => startCheckout(t.db, deps, secondCart.cart!.credentials.token, secondCart.cart!.credentials.key));
        // Wait until startCheckout blocks on the exclusive shard advisory lock held by deleteDiscount.
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const { rows } = await t.pool.query("select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [me.pid]);
          if (rows.length) break;
          await new Promise((r) => setTimeout(r, 20));
        }
      }, { orgId });

      await assert.rejects(checkoutPromise, (err: unknown) => (err as { reason?: string })?.reason === "discount_unavailable");
      const openForSecond = await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.cartId, secondCart.cart!.cart.id)));
      assert.equal(openForSecond.length, 0);
      assert.equal(await withTx(t.db, (tx) => countCodeUse(tx, orgId, "TEMP10", 1), { orgId }), false);
    });
    const violations = await checkInvariants(t.pool);
    assert.deepEqual(violations, [], formatViolations(violations));
  });

  test("discountUseShard spreads UUIDv7 checkout ids deterministically across 0..63", () => {
    const seen = new Set<number>();
    for (let i = 0; i < 512; i++) {
      const id = randomUUIDv7();
      const s = discountUseShard(id);
      assert.equal(s, discountUseShard(id));
      assert.ok(s >= 0 && s < 64);
      seen.add(s);
    }
    assert.ok(seen.size >= 55, `expected near-full shard spread across 64 buckets, got ${seen.size}`);
    assert.equal(discountUseShard(undefined), 0);
  });
});
