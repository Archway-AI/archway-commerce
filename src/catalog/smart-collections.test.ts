// Smart collections against a real Postgres: the seeded mock shop (29 products, 315 variants, collections men/women/tops/...),
// rules compiled to SQL and checked against a plain-JavaScript reading of the same rows, membership kept in sync by the admin
// writes, and bad rules refused with 400 through the admin API.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { collectionProducts, collections, inventoryLevels, locations, outbox, products, variants } from "../db/schema.ts";
import { adminRoutes } from "../admin/routes.ts";
import { ACTIONS } from "../governance/actions.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { syncAll, syncCollection, syncProducts, validateRuleSet } from "./smart-collections.ts";
import { seedKey, testKey } from "../governance/test-support.ts";

const ORG = "00000000-0000-4000-8000-000000000001";
const TOKEN = testKey("smart-collections-admin-token");

type Json = Record<string, any>;
type Rule = { column: string; relation: string; condition: string };

describe("smart collections", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Hono;
  let n = 0;

  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/admin/v1/orgs/${ORG}${path}`, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const ok = async (method: string, path: string, body?: unknown, status = 200) => {
    const res = await call(method, path, body);
    assert.equal(res.status, status, JSON.stringify(res.json));
    return res.json;
  };

  /** A collection with these rules, made through the admin API. */
  const smart = async (rules: Rule[], appliedDisjunctively = false) => {
    const made = await ok("POST", "/collections", { title: `Smart ${++n}`, handle: `smart-${n}` }, 201);
    const set = await ok("PUT", `/collections/${made.id}/rules`, { expectedVersion: made.version, ruleSet: { appliedDisjunctively, rules } });
    return { id: made.id as string, handle: `smart-${n}`, version: set.version as number, changed: set.changed as boolean };
  };
  const rule = (column: string, relation: string, condition = ""): Rule => ({ column, relation, condition });

  const members = async (collectionId: string) => (await t.db.select({ handle: products.handle }).from(collectionProducts)
    .innerJoin(products, and(eq(products.orgId, collectionProducts.orgId), eq(products.id, collectionProducts.productId)))
    .where(eq(collectionProducts.collectionId, collectionId))).map((r) => r.handle).sort();

  /** Every product with its variants and what each variant can sell, read with plain selects. */
  const world = async () => {
    const [ps, vs, levels, places] = await Promise.all([
      t.db.select().from(products), t.db.select().from(variants), t.db.select().from(inventoryLevels), t.db.select().from(locations),
    ]);
    const active = new Set(places.filter((l) => l.active).map((l) => l.id));
    return ps.map((p) => ({
      ...p,
      variants: vs.filter((v) => v.productId === p.id).map((v) => ({
        ...v,
        sellable: levels.filter((l) => l.variantId === v.id && active.has(l.locationId)).reduce((sum, l) => sum + l.onHand - l.committed - l.reserved, 0),
      })),
    }));
  };
  type P = Awaited<ReturnType<typeof world>>[number];
  const expected = async (match: (p: P) => boolean) => (await world()).filter(match).map((p) => p.handle).sort();

  const collectionEvents = async (handle: string) =>
    (await t.db.select().from(outbox).where(eq(outbox.topic, "collections/update"))).filter((r) => (r.payload as Json).handle === handle).length;

  const newProduct = async (over: Json = {}) => {
    const made = await ok("POST", "/products", { title: `Scratch ${++n}`, handle: `scratch-${n}`, ...over }, 201);
    return { ...made, handle: `scratch-${n}` } as { id: string; version: number; handle: string };
  };
  const newVariant = (productId: string, over: Json = {}) => ok("POST", `/products/${productId}/variants`, { priceMinor: 1500, ...over }, 201);

  before(async () => {
    t = await testDatabase("sc", { seeded: true });
    app = new Hono();
    app.onError((err, c) => { console.error(err); return c.json({ error: "Internal error" }, 500); });
    const { rows: [seeded] } = await t.pool.query<{ org_id: string }>("select org_id from base.cm__shops limit 1");
    await seedKey(t.db, seeded.org_id, TOKEN);
    app.route("/", adminRoutes(t.db, {}));
  });
  after(async () => { await t.drop(); });

  describe("what a rule matches", () => {
    test("TAG EQUALS gives the seeded men collection's products, whatever the case", async () => {
      const [men] = await t.db.select().from(collections).where(eq(collections.handle, "men"));
      const seeded = await members(men.id);
      assert.equal(seeded.length, 10);
      for (const condition of ["men", "MEN"]) assert.deepEqual(await members((await smart([rule("TAG", "EQUALS", condition)])).id), seeded);
    });

    test("tag relations look at the whole tag set: NOT_EQUALS and NOT_CONTAINS mean no tag matches", async () => {
      const cases: [Rule, (tags: string[]) => boolean][] = [
        [rule("TAG", "NOT_EQUALS", "men"), (tags) => !tags.includes("men")],
        [rule("TAG", "CONTAINS", "ess"), (tags) => tags.some((x) => x.includes("ess"))],
        [rule("TAG", "NOT_CONTAINS", "ess"), (tags) => !tags.some((x) => x.includes("ess"))],
        [rule("TAG", "STARTS_WITH", "TOP"), (tags) => tags.some((x) => x.startsWith("top"))],
        [rule("TAG", "ENDS_WITH", "ories"), (tags) => tags.some((x) => x.endsWith("ories"))],
      ];
      for (const [r, matches] of cases) {
        const found = await members((await smart([r])).id);
        assert.deepEqual(found, await expected((p) => matches(p.tags)), `${r.relation} ${r.condition}`);
        assert.ok(found.length > 0 && found.length < (await expected(() => true)).length, `${r.relation} should select some, not all or none`);
      }
    });

    test("TITLE, TYPE and VENDOR text relations are case-insensitive", async () => {
      const cases: [Rule, (p: P) => boolean][] = [
        [rule("TITLE", "CONTAINS", "HOODIE"), (p) => p.title.toLowerCase().includes("hoodie")],
        [rule("TITLE", "NOT_CONTAINS", "hoodie"), (p) => !p.title.toLowerCase().includes("hoodie")],
        [rule("TITLE", "STARTS_WITH", "soft cotton"), (p) => p.title.toLowerCase().startsWith("soft cotton")],
        [rule("TITLE", "ENDS_WITH", "JAM"), (p) => p.title.toLowerCase().endsWith("jam")],
        [rule("TITLE", "EQUALS", "beanie"), (p) => p.title.toLowerCase() === "beanie"],
        [rule("TITLE", "NOT_EQUALS", "beanie"), (p) => p.title.toLowerCase() !== "beanie"],
        [rule("VENDOR", "EQUALS", "MOCK.SHOP"), (p) => p.vendor.toLowerCase() === "mock.shop"],
        [rule("VENDOR", "NOT_EQUALS", "mock.shop"), (p) => p.vendor.toLowerCase() !== "mock.shop"],
        [rule("VENDOR", "CONTAINS", "ck.sh"), (p) => p.vendor.toLowerCase().includes("ck.sh")],
        [rule("TYPE", "IS_NOT_SET"), (p) => p.productType === ""],
        [rule("TYPE", "IS_SET"), (p) => p.productType !== ""],
        [rule("VENDOR", "IS_SET"), (p) => p.vendor !== ""],
        [rule("TITLE", "CONTAINS", "50%_off"), () => false], // % and _ are plain characters, not wildcards
      ];
      for (const [r, matches] of cases) assert.deepEqual(await members((await smart([r])).id), await expected(matches), `${r.column} ${r.relation} ${r.condition}`);
    });

    test("price conditions are in the shop currency's major units and match when any variant of the product matches", async () => {
      const cases: [Rule, (minor: bigint) => boolean][] = [
        [rule("VARIANT_PRICE", "GREATER_THAN", "50"), (m) => m > 5000n],
        [rule("VARIANT_PRICE", "LESS_THAN", "25.5"), (m) => m < 2550n],
        [rule("VARIANT_PRICE", "EQUALS", "10"), (m) => m === 1000n],
        [rule("VARIANT_PRICE", "NOT_EQUALS", "100"), (m) => m !== 10000n],
      ];
      for (const [r, matches] of cases) {
        const found = await members((await smart([r])).id);
        assert.deepEqual(found, await expected((p) => p.variants.some((v) => matches(v.priceMinor))), `${r.relation} ${r.condition}`);
        assert.ok(found.length > 0, `${r.relation} ${r.condition} selects something`);
      }
    });

    test("VARIANT_TITLE, weight, compare-at price and price reduction", async () => {
      const heavy = await newProduct({ tags: ["weights"] });
      const light = await newVariant(heavy.id, { priceMinor: 3000, compareAtMinor: 4000, options: [{ name: "Size", value: "Light" }] });
      const bulky = await newVariant(heavy.id, { priceMinor: 3000, options: [{ name: "Size", value: "Bulky" }] });
      await t.db.update(variants).set({ weightGrams: 250 }).where(eq(variants.id, light.id));
      await t.db.update(variants).set({ weightGrams: 5000 }).where(eq(variants.id, bulky.id));

      const cases: [Rule, (p: P) => boolean][] = [
        [rule("VARIANT_TITLE", "EQUALS", "bulky"), (p) => p.variants.some((v) => v.title.toLowerCase() === "bulky")],
        [rule("VARIANT_TITLE", "CONTAINS", "ligh"), (p) => p.variants.some((v) => v.title.toLowerCase().includes("ligh"))],
        [rule("VARIANT_WEIGHT", "GREATER_THAN", "1000"), (p) => p.variants.some((v) => (v.weightGrams ?? -1) > 1000)],
        [rule("VARIANT_WEIGHT", "EQUALS", "250"), (p) => p.variants.some((v) => v.weightGrams === 250)],
        [rule("VARIANT_WEIGHT", "IS_NOT_SET"), (p) => p.variants.some((v) => v.weightGrams === null)],
        [rule("VARIANT_COMPARE_AT_PRICE", "IS_SET"), (p) => p.variants.some((v) => v.compareAtMinor !== null)],
        [rule("VARIANT_COMPARE_AT_PRICE", "IS_NOT_SET"), (p) => p.variants.some((v) => v.compareAtMinor === null)],
        [rule("VARIANT_COMPARE_AT_PRICE", "GREATER_THAN", "30"), (p) => p.variants.some((v) => v.compareAtMinor !== null && v.compareAtMinor > 3000n)],
        [rule("IS_PRICE_REDUCED", "EQUALS", "true"), (p) => p.variants.some((v) => v.compareAtMinor !== null && v.compareAtMinor > v.priceMinor)],
        [rule("IS_PRICE_REDUCED", "EQUALS", "false"), (p) => !p.variants.some((v) => v.compareAtMinor !== null && v.compareAtMinor > v.priceMinor)],
      ];
      for (const [r, matches] of cases) assert.deepEqual(await members((await smart([r])).id), await expected(matches), `${r.column} ${r.relation} ${r.condition}`);
      assert.deepEqual(await members((await smart([rule("IS_PRICE_REDUCED", "EQUALS", "true")])).id), [heavy.handle]);
    });

    test("PRODUCT_TAXONOMY_NODE_ID EQUALS matches the category and its descendants; the gid form is the same id", async () => {
      const tree: [string, string[]][] = [
        ["aa-2-1", ["aa-2-1"]], ["aa-2", ["aa-2", "aa-2-1"]], ["aa", ["aa", "aa-2", "aa-2-1"]],
        ["gid://shopify/TaxonomyCategory/aa-2", ["aa-2", "aa-2-1"]], ["aa-9", []],
      ];
      for (const [condition, inside] of tree) {
        const found = await members((await smart([rule("PRODUCT_TAXONOMY_NODE_ID", "EQUALS", condition)])).id);
        assert.deepEqual(found, await expected((p) => p.categoryId !== null && inside.includes(p.categoryId)), condition);
      }
      assert.equal((await expected((p) => p.categoryId === "aa-2-1")).length, 1, "the seed has one arm warmer");
      assert.ok((await expected((p) => p.categoryId === "aa")).length > 20);
      assert.deepEqual(
        await members((await smart([rule("PRODUCT_TAXONOMY_NODE_ID", "NOT_EQUALS", "aa-2")])).id),
        await expected((p) => p.categoryId !== "aa-2-1" && p.categoryId !== "aa-2"),
      );
    });

    test("a product with no category is outside every category, so NOT_EQUALS matches it", async () => {
      const bare = await newProduct();
      const inAa = await smart([rule("PRODUCT_TAXONOMY_NODE_ID", "EQUALS", "aa")]);
      const notAa = await smart([rule("PRODUCT_TAXONOMY_NODE_ID", "NOT_EQUALS", "aa")]);
      assert.ok(!(await members(inAa.id)).includes(bare.handle));
      assert.deepEqual(await members(notAa.id), await expected((p) => p.categoryId === null));
      assert.ok((await members(notAa.id)).includes(bare.handle));
    });

    test("applied conjunctively every rule must match; disjunctively one is enough", async () => {
      const rules = [rule("TAG", "EQUALS", "men"), rule("TAG", "EQUALS", "tops")];
      const all = await members((await smart(rules, false)).id);
      const any = await members((await smart(rules, true)).id);
      assert.deepEqual(all, await expected((p) => p.tags.includes("men") && p.tags.includes("tops")));
      assert.deepEqual(any, await expected((p) => p.tags.includes("men") || p.tags.includes("tops")));
      assert.ok(all.length > 0 && all.length < any.length);
    });
  });

  describe("keeping membership in sync", () => {
    test("a tag change on a product moves it into and out of the collection, queueing one collections/update each time", async () => {
      const made = await newProduct({ tags: ["plain"] });
      const col = await smart([rule("TAG", "EQUALS", "featured-now")]);
      const queued = await collectionEvents(col.handle); // the rule change itself
      assert.equal(queued, 1);

      await ok("PATCH", `/products/${made.id}`, { expectedVersion: made.version, tags: ["plain", "featured-now"] });
      assert.deepEqual(await members(col.id), [made.handle]);
      assert.equal(await collectionEvents(col.handle), queued + 1);

      await ok("PATCH", `/products/${made.id}`, { expectedVersion: made.version + 1, title: "Renamed, same tags" });
      assert.equal(await collectionEvents(col.handle), queued + 1, "no membership change, no event");

      await ok("PATCH", `/products/${made.id}`, { expectedVersion: made.version + 2, tags: ["plain"] });
      assert.deepEqual(await members(col.id), []);
      assert.equal(await collectionEvents(col.handle), queued + 2);
    });

    test("creating a product that matches adds it; a title, vendor, type or category change is picked up too", async () => {
      const col = await smart([rule("TITLE", "CONTAINS", "zebra"), rule("VENDOR", "EQUALS", "Stripes"), rule("TYPE", "EQUALS", "Rug"), rule("PRODUCT_TAXONOMY_NODE_ID", "EQUALS", "aa-2")]);
      const made = await newProduct({ title: "Plain thing", vendor: "Stripes", productType: "Rug", categoryId: "aa-2-1" });
      assert.deepEqual(await members(col.id), []);
      await ok("PATCH", `/products/${made.id}`, { expectedVersion: made.version, title: "A Zebra thing" });
      assert.deepEqual(await members(col.id), [made.handle]);
      await ok("PATCH", `/products/${made.id}`, { expectedVersion: made.version + 1, categoryId: null });
      assert.deepEqual(await members(col.id), []);
      await ok("PATCH", `/products/${made.id}`, { expectedVersion: made.version + 2, categoryId: "aa-2" });
      assert.deepEqual(await members(col.id), [made.handle]);

      const born = await newProduct({ title: "Zebra born matching", vendor: "stripes", productType: "rug", categoryId: "aa-2" });
      assert.deepEqual(await members(col.id), [made.handle, born.handle].sort());
    });

    test("a variant's price and a new variant change membership", async () => {
      const made = await newProduct({ tags: ["price-watch"] });
      const col = await smart([rule("TAG", "EQUALS", "price-watch"), rule("VARIANT_PRICE", "LESS_THAN", "20")]);
      const cheap = await newVariant(made.id, { priceMinor: 4500 });
      assert.deepEqual(await members(col.id), []);
      await ok("PATCH", `/variants/${cheap.id}`, { expectedVersion: cheap.version, priceMinor: 1900 });
      assert.deepEqual(await members(col.id), [made.handle]);
      await ok("PATCH", `/variants/${cheap.id}`, { expectedVersion: cheap.version + 1, priceMinor: 2000 });
      assert.deepEqual(await members(col.id), []);
      await newVariant(made.id, { priceMinor: 100, options: [{ name: "Title", value: "Sale" }] });
      assert.deepEqual(await members(col.id), [made.handle]);
    });

    test("a stock change moves a product in and out of a VARIANT_INVENTORY rule", async () => {
      const made = await newProduct({ tags: ["stock-watch"] });
      const variant = await newVariant(made.id);
      const col = await smart([rule("TAG", "EQUALS", "stock-watch"), rule("VARIANT_INVENTORY", "GREATER_THAN", "0")]);
      assert.deepEqual(await members(col.id), []);

      await ok("PUT", `/variants/${variant.id}/stock`, { expectedVersion: variant.version, onHand: 5, reason: "received" });
      assert.deepEqual(await members(col.id), [made.handle]);
      const low = await smart([rule("TAG", "EQUALS", "stock-watch"), rule("VARIANT_INVENTORY", "LESS_THAN", "3")]);
      assert.deepEqual(await members(low.id), []);

      await ok("PUT", `/variants/${variant.id}/stock`, { expectedVersion: variant.version + 1, onHand: 2, reason: "correction" });
      assert.deepEqual(await members(low.id), [made.handle]);
      assert.deepEqual(await members(col.id), [made.handle]);
      await ok("PUT", `/variants/${variant.id}/stock`, { expectedVersion: variant.version + 2, onHand: 0, reason: "correction" });
      assert.deepEqual(await members(col.id), []);
    });

    test("sellable stock is on hand less committed and reserved, at active locations only", async () => {
      const made = await newProduct({ tags: ["sellable-watch"] });
      const variant = await newVariant(made.id);
      const col = await smart([rule("TAG", "EQUALS", "sellable-watch"), rule("VARIANT_INVENTORY", "EQUALS", "4")]);
      await ok("PUT", `/variants/${variant.id}/stock`, { expectedVersion: variant.version, onHand: 10, reason: "received" });
      assert.deepEqual(await members(col.id), []);

      await t.db.update(inventoryLevels).set({ committed: 3, reserved: 3 }).where(eq(inventoryLevels.variantId, variant.id));
      await withTx(t.db, (tx) => syncProducts(tx, ORG, [made.id]));
      assert.deepEqual(await members(col.id), [made.handle]);

      const [level] = await t.db.select().from(inventoryLevels).where(eq(inventoryLevels.variantId, variant.id));
      await t.db.update(locations).set({ active: false }).where(eq(locations.id, level.locationId));
      await withTx(t.db, (tx) => syncProducts(tx, ORG, [made.id]));
      assert.deepEqual(await members(col.id), [], "an inactive location holds nothing sellable");
      await t.db.update(locations).set({ active: true }).where(eq(locations.id, level.locationId));
      await withTx(t.db, (tx) => syncAll(tx, ORG)); // the direct writes above are done; leave every collection consistent
    });

    test("syncCollection and syncAll report a change once, then none; new members are placed after the last position", async () => {
      const made = await newProduct({ tags: ["positioned"] });
      const col = await smart([rule("TAG", "EQUALS", "positioned")]);
      const before = (await t.db.select().from(outbox).where(eq(outbox.topic, "collections/update"))).length;
      assert.equal(await withTx(t.db, (tx) => syncCollection(tx, ORG, col.id)), false);
      assert.deepEqual(await withTx(t.db, (tx) => syncAll(tx, ORG)), []);
      assert.equal((await t.db.select().from(outbox).where(eq(outbox.topic, "collections/update"))).length, before);

      const second = await newProduct({ tags: ["positioned"] });
      const third = await newProduct({ tags: ["positioned"] });
      const rows = await t.db.select().from(collectionProducts).where(eq(collectionProducts.collectionId, col.id)).orderBy(asc(collectionProducts.position));
      assert.equal(rows.length, 3);
      assert.deepEqual(rows.map((r) => r.position), [0, 1, 2]);
      assert.deepEqual(await members(col.id), [made.handle, second.handle, third.handle].sort());

      // Removing a middle member leaves a gap; the next member goes after the highest position, not into the gap.
      await ok("PATCH", `/products/${second.id}`, { expectedVersion: second.version, tags: [] });
      const fourth = await newProduct({ tags: ["positioned"] });
      const after = await t.db.select().from(collectionProducts).where(eq(collectionProducts.collectionId, col.id));
      assert.equal(after.find((r) => r.productId === fourth.id)?.position, 3);
    });

    test("manual collections are never touched, and syncAll repairs a smart collection that drifted", async () => {
      const [men] = await t.db.select().from(collections).where(eq(collections.handle, "men"));
      assert.equal(men.ruleSet, null);
      const before = await members(men.id);
      const version = men.version;
      const made = await newProduct({ tags: ["men"] });
      await withTx(t.db, async (tx) => {
        await syncProducts(tx, ORG, [made.id]);
        assert.deepEqual(await syncAll(tx, ORG).then((ids) => ids.includes(men.id)), false);
      });
      assert.deepEqual(await members(men.id), before);
      assert.equal((await t.db.select().from(collections).where(eq(collections.id, men.id)))[0].version, version);

      const col = await smart([rule("TAG", "EQUALS", "drift")]);
      const drifting = await newProduct({ tags: ["drift"] });
      await t.db.delete(collectionProducts).where(eq(collectionProducts.collectionId, col.id));
      assert.deepEqual(await members(col.id), []);
      const resync = await ok("POST", "/collections/resync");
      assert.deepEqual(resync.collectionIds, [col.id]);
      assert.deepEqual(await members(col.id), [drifting.handle]);
      assert.deepEqual((await ok("POST", "/collections/resync")).collectionIds, []);
    });
  });

  describe("the rules route", () => {
    test("setting rules stores them, bumps the version once, syncs, and queues exactly one event", async () => {
      const made = await ok("POST", "/collections", { title: "Route one", handle: "route-one" }, 201);
      const res = await ok("PUT", `/collections/${made.id}/rules`, { expectedVersion: made.version, ruleSet: { appliedDisjunctively: false, rules: [rule("TAG", "EQUALS", "men")] } });
      assert.deepEqual([res.id, res.version, res.changed, typeof res.legacyId], [made.id, 2, true, "number"]);
      const [row] = await t.db.select().from(collections).where(eq(collections.id, made.id));
      assert.deepEqual(row.ruleSet, { appliedDisjunctively: false, rules: [rule("TAG", "EQUALS", "men")] });
      assert.deepEqual(await members(made.id), await expected((p) => p.tags.includes("men")));
      assert.equal(await collectionEvents("route-one"), 1);

      const again = await ok("PUT", `/collections/${made.id}/rules`, { expectedVersion: 2, ruleSet: row.ruleSet });
      assert.deepEqual([again.version, again.changed], [3, false]);
    });

    test("null makes the collection manual again and keeps its members", async () => {
      const col = await smart([rule("TAG", "EQUALS", "women")]);
      const kept = await members(col.id);
      assert.ok(kept.length > 0);
      const res = await ok("PUT", `/collections/${col.id}/rules`, { expectedVersion: col.version, ruleSet: null });
      assert.equal(res.changed, false);
      assert.equal((await t.db.select().from(collections).where(eq(collections.id, col.id)))[0].ruleSet, null);
      const made = await newProduct({ tags: ["women"] });
      assert.deepEqual(await members(col.id), kept, `${made.handle} is not added to a manual collection`);
    });

    test("a stale version is 409, an unknown collection 404, and a missing ruleSet 400", async () => {
      const col = await smart([rule("TAG", "EQUALS", "men")]);
      assert.equal((await call("PUT", `/collections/${col.id}/rules`, { expectedVersion: col.version - 1, ruleSet: null })).status, 409);
      assert.equal((await call("PUT", `/collections/${"0".repeat(8)}-0000-4000-8000-000000000000/rules`, { expectedVersion: 1, ruleSet: null })).status, 404);
      assert.equal((await call("PUT", `/collections/${col.id}/rules`, { expectedVersion: col.version })).status, 400);
    });

    test("bad rules are refused with 400 and nothing is written", async () => {
      const col = await smart([rule("TAG", "EQUALS", "men")]);
      const many = Array.from({ length: 61 }, () => rule("TAG", "EQUALS", "men"));
      const bad: [string, unknown][] = [
        ["not an object", "men"],
        ["rules missing", { appliedDisjunctively: false }],
        ["no rules", { appliedDisjunctively: false, rules: [] }],
        ["61 rules", { appliedDisjunctively: false, rules: many }],
        ["appliedDisjunctively not a boolean", { appliedDisjunctively: "yes", rules: [rule("TAG", "EQUALS", "men")] }],
        ["unknown column", { appliedDisjunctively: false, rules: [rule("COLOR", "EQUALS", "red")] }],
        ["unknown relation", { appliedDisjunctively: false, rules: [rule("TAG", "LIKE", "men")] }],
        ["relation the column does not take", { appliedDisjunctively: false, rules: [rule("TAG", "GREATER_THAN", "1")] }],
        ["price with a text relation", { appliedDisjunctively: false, rules: [rule("VARIANT_PRICE", "CONTAINS", "1")] }],
        ["price that is not a number", { appliedDisjunctively: false, rules: [rule("VARIANT_PRICE", "LESS_THAN", "ten")] }],
        ["a number too long to be a price", { appliedDisjunctively: false, rules: [rule("VARIANT_PRICE", "LESS_THAN", "1".repeat(30))] }],
        ["empty text condition", { appliedDisjunctively: false, rules: [rule("TITLE", "CONTAINS", "")] }],
        ["condition on IS_SET", { appliedDisjunctively: false, rules: [rule("TYPE", "IS_SET", "x")] }],
        ["IS_SET on a column that is always set", { appliedDisjunctively: false, rules: [rule("TITLE", "IS_SET")] }],
        ["price reduced is not true or false", { appliedDisjunctively: false, rules: [rule("IS_PRICE_REDUCED", "EQUALS", "maybe")] }],
        ["price reduced with a number relation", { appliedDisjunctively: false, rules: [rule("IS_PRICE_REDUCED", "GREATER_THAN", "1")] }],
        ["category that is not an id", { appliedDisjunctively: false, rules: [rule("PRODUCT_TAXONOMY_NODE_ID", "EQUALS", "Apparel; drop table")] }],
        ["category with CONTAINS", { appliedDisjunctively: false, rules: [rule("PRODUCT_TAXONOMY_NODE_ID", "CONTAINS", "aa")] }],
        ["rule that is not an object", { appliedDisjunctively: false, rules: ["TAG"] }],
        ["condition that is not text", { appliedDisjunctively: false, rules: [{ column: "TAG", relation: "EQUALS", condition: 3 }] }],
      ];
      for (const [name, ruleSet] of bad) {
        const res = await call("PUT", `/collections/${col.id}/rules`, { expectedVersion: col.version, ruleSet });
        assert.equal(res.status, 400, `${name}: ${JSON.stringify(res.json)}`);
        assert.equal(typeof res.json.error, "string");
        assert.throws(() => validateRuleSet(ruleSet), { status: 400 }, name);
      }
      const [row] = await t.db.select().from(collections).where(eq(collections.id, col.id));
      assert.equal(row.version, col.version);
      assert.deepEqual(row.ruleSet, { appliedDisjunctively: false, rules: [rule("TAG", "EQUALS", "men")] });
    });

    test("a quote or SQL in a text condition is just text", async () => {
      const col = await smart([rule("TITLE", "CONTAINS", "'; drop table base.cm__products; --")]);
      assert.deepEqual(await members(col.id), []);
      assert.equal((await t.db.select().from(products)).length > 0, true);
    });

    test("validateRuleSet normalises: a category gid becomes the bare id and IS_SET drops its condition", () => {
      assert.deepEqual(
        validateRuleSet({ appliedDisjunctively: true, rules: [{ column: "PRODUCT_TAXONOMY_NODE_ID", relation: "EQUALS", condition: "gid://shopify/TaxonomyCategory/aa-1-2" }, { column: "TYPE", relation: "IS_SET" }] }),
        { appliedDisjunctively: true, rules: [rule("PRODUCT_TAXONOMY_NODE_ID", "EQUALS", "aa-1-2"), rule("TYPE", "IS_SET")] },
      );
    });
  });

  describe("the taxonomy list", () => {
    test("a category can be selected by ID with its full path", async () => {
      const rows = (await ok("GET", "/taxonomy/categories?query=aa-2-1&includePath=true")).categories as Json[];
      assert.equal(rows.length, 1);
      assert.equal(rows[0].fullName, "Apparel & Accessories > Clothing Accessories > Arm Warmers & Sleeves");
    });

    test("lists id, name and parent, filters by name or parent, and caps the page at 100", async () => {
      const all = (await ok("GET", "/taxonomy/categories")).categories as Json[];
      assert.deepEqual(all.map((c) => c.id), ["aa", "aa-2-1", "aa-2"], "ordered by name");
      assert.deepEqual(all[2], { id: "aa-2", name: "Clothing Accessories", parentId: "aa" });
      assert.deepEqual(all[0], { id: "aa", name: "Apparel & Accessories", parentId: null });
      assert.deepEqual(((await ok("GET", "/taxonomy/categories?query=ARM")).categories as Json[]).map((c) => c.id), ["aa-2-1"]);
      assert.deepEqual(((await ok("GET", "/taxonomy/categories?parentId=aa")).categories as Json[]).map((c) => c.id), ["aa-2"]);
      assert.equal(((await ok("GET", "/taxonomy/categories?parentId=null")).categories as Json[]).length, 3);
      assert.equal(((await ok("GET", "/taxonomy/categories?limit=1")).categories as Json[]).length, 1);
      assert.equal(((await ok("GET", "/taxonomy/categories?query=%25")).categories as Json[]).length, 0, "% is a plain character");
      assert.deepEqual((await ok("GET", "/taxonomy/categories?ids=aa-2,aa,unknown&query=clothing")).categories, [all[2]]);
      for (const ids of ["", "aa,,aa-2", "gid:aa", Array(101).fill("aa").join(",")]) {
        assert.equal((await call("GET", `/taxonomy/categories?ids=${ids}`)).status, 400);
      }
      for (const limit of ["0", "101", "x"]) assert.equal((await call("GET", `/taxonomy/categories?limit=${limit}`)).status, 400, limit);
    });
  });

  test("exact names rank ahead of earlier substring matches before pagination", async () => {
    await t.pool.query("insert into base.cm__taxonomy_categories (org_id,id,name) values ($1,'tea-1','Apple tea'), ($1,'tea-2','Tea')", [ORG]);
    const result = await ok("GET", "/taxonomy/categories?query=TEA&limit=1");
    assert.deepEqual(result.categories, [{ id: "tea-2", name: "Tea", parentId: null }]);
  });

  test("the governed actions it adds", () => {
    const names = ["cm.collection.set_rules", "cm.collection.resync"] as const;
    assert.deepEqual(names.map((n) => [n, ACTIONS[n].movesMoney, DEFAULT_RULES[n].level]), [["cm.collection.set_rules", false, 2], ["cm.collection.resync", false, 1]]);
  });
});
