// Search merchandising (db/0891) on a real Postgres: synonym groups and pinned product boosts through the governed Admin routes and the Storefront
// `search` and `predictiveSearch` fields, and the forced tenant policy as the restricted (NOSUPERUSER NOBYPASSRLS) app role.
import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { sql } from "drizzle-orm";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { withTx } from "../db/client.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { products } from "../db/schema.ts";
import { seedShop } from "../checkout/test-support.ts";
import { MAX_TOTAL_WORD_CONDITIONS, createCatalogPort, searchClauses } from "./port.ts";
import type { ProductListQuery } from "./port.ts";
import {
  applyRules, boostInput, createSynonym, deleteBoost, deleteSynonym, listBoosts, listSynonyms, loadSearchRules, normalizeQuery, synonymInput, updateSynonym, upsertBoost,
} from "./search-merchandising.ts";

type Json = any;

describe("search merchandising", () => {
  let s: MockShop;
  const made: Record<string, string> = {};
  const product = async (key: string, title: string, over: Json = {}) => {
    const p = await s.ok("POST", "/products", { title, handle: `smx-${key.toLowerCase()}`, status: "active", vendor: "Acme", variants: [{ priceMinor: 1000 }], ...over }, 201);
    made[key] = p.id;
    return p.id as string;
  };
  const titles = (nodes: Json[]) => nodes.map((n) => n.title);
  const find = async (query: string, extra = "") => {
    const r = await s.gql(`{ search(query: ${JSON.stringify(query)}, first: 20, types: [PRODUCT] ${extra}) { totalCount nodes { ... on Product { title } } } }`);
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    return { titles: titles(r.data.search.nodes), total: r.data.search.totalCount as number, statements: r.sql };
  };
  const predict = async (query: string) => {
    const r = await s.gql(`{ predictiveSearch(query: ${JSON.stringify(query)}, types: [PRODUCT], unavailableProducts: SHOW) { products { title } } }`);
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    return titles(r.data.predictiveSearch.products);
  };

  before(async () => {
    s = await mockShop("smx");
    await product("sneakers", "Leather Sneakerz", { variants: [{ priceMinor: 9000 }] });
    await product("draftsneakers", "Draft Sneakerz", { status: "draft" });
    // Organic order of a relevance search is oldest first: A, B. C does not match the words and is the newest.
    await product("runA", "Runwordx Shorts", { variants: [{ priceMinor: 3000 }] });
    await product("runB", "Runwordx Socks", { variants: [{ priceMinor: 2000 }] });
    await product("other", "Trail Shoe", { vendor: "Other", variants: [{ priceMinor: 1000 }] });
    await product("draft", "Hidden Draft", { status: "draft" });
  });
  after(async () => { await s.dropAll(); });

  describe("input", () => {
    test("terms are normalized, deduplicated and bounded; a query is trimmed, collapsed and lower-cased", () => {
      assert.equal(normalizeQuery("  Running   SHOES \n"), "running shoes");
      assert.deepEqual(synonymInput({ terms: ["  Sneakers ", "TRAINERS", "sneakers", "Running   Shoes"] }, true), { terms: ["sneakers", "trainers", "running shoes"] });
      for (const terms of [["one"], ["a", "A", " a "], [], "sneakers", ["ok", ""], ["ok", 3], ["ok", "x".repeat(65)], ["ok", "!!!"], Array.from({ length: 21 }, (_, i) => `t${i}`)]) {
        assert.throws(() => synonymInput({ terms }, true), { status: 400 }, JSON.stringify(terms));
      }
      assert.equal(synonymInput({ terms: Array.from({ length: 20 }, (_, i) => `t${i}`) }, true).terms!.length, 20);
      assert.throws(() => synonymInput({}, true), { status: 400 });
      assert.throws(() => synonymInput({}, false), { status: 400 });
      assert.throws(() => synonymInput({ terms: ["a", "b"], surprise: 1 }, true), { status: 400 });
      const id = randomUUID();
      assert.deepEqual(boostInput({ query: "  Running ", productIds: [id.toUpperCase(), id] }), { query: "running", productIds: [id], enabled: true });
      for (const body of [{ query: "", productIds: [id] }, { query: "running", productIds: [] }, { query: "running", productIds: ["nope"] }, { query: "running" },
        { query: "running", productIds: Array.from({ length: 21 }, () => randomUUID()) }, { query: "!!", productIds: [id] }]) {
        assert.throws(() => boostInput(body as Json), { status: 400 }, JSON.stringify(body));
      }
    });

    test("the rules a query reads: groups holding a run of its words, a boost only for the whole query and a relevance sort", () => {
      const rules = { synonyms: [["sneakers", "trainers", "running shoes"], ["shirt", "tee"]], boosts: new Map([["running", ["p1"]]]) };
      assert.deepEqual(applyRules(rules, "Trainers", true), { expansion: [["sneakers", "trainers", "running shoes"]] });
      assert.deepEqual(applyRules(rules, "red running shoes", true), { expansion: [["sneakers", "trainers", "running shoes"]] });
      assert.deepEqual(applyRules(rules, "running", true), { pins: ["p1"] });
      assert.deepEqual(applyRules(rules, "running", false), {});
      assert.deepEqual(applyRules(rules, "running fast", true), {});
      assert.deepEqual(applyRules(rules, "*", true), {});
      assert.deepEqual(applyRules({ synonyms: [], boosts: new Map() }, "trainers", true), {});
    });

    test("worst-case synonym rules never emit more word conditions than the global budget, across all clauses and alternatives", () => {
      const total = (clauses: string[][][]) => clauses.reduce((n, alts) => n + alts.reduce((m, words) => m + words.length, 0), 0);
      // 5 groups of 20 terms: one single word of the query, the rest multi-word phrases of fresh words.
      const synonyms = Array.from({ length: 5 }, (_, g) => [`w${g}`, ...Array.from({ length: 19 }, (_, k) => `p${g}x${k} q${g}x${k} r${g}x${k}`)]);
      const rules = { synonyms, boosts: new Map<string, string[]>() };
      for (const n of [5, 30, 60, 100]) {
        const query = Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
        const applied = applyRules(rules, query, true);
        assert.ok(applied.expansion?.length, `${n} words: the groups apply`);
        const clauses = searchClauses(query, applied.expansion);
        assert.ok(total(clauses) <= MAX_TOTAL_WORD_CONDITIONS, `${n} words: ${total(clauses)} conditions`);
        assert.equal(clauses.length, n, "every query word keeps its clause");
        for (const [i, alts] of clauses.entries()) assert.deepEqual(alts[0], [`w${i}`], "the plain word is always first");
      }
      // A 100-word query of repeated one-word groups: the budget bounds the 20-term groups of every word, not one clause.
      const wide = Array.from({ length: 100 }, (_, i) => Array.from({ length: 20 }, (_, k) => (k === 0 ? `w${i}` : `s${i}x${k}`)));
      const q = Array.from({ length: 100 }, (_, i) => `w${i}`).join(" ");
      assert.ok(total(searchClauses(q, wide)) <= MAX_TOTAL_WORD_CONDITIONS);
      assert.ok(MAX_TOTAL_WORD_CONDITIONS <= 150);
    });
  });

  describe("synonym groups through the Admin API and the Storefront", () => {
    test("a group makes one term find the products of the others, in search and predictive search, until it is disabled or deleted", async () => {
      assert.deepEqual((await find("sneakerz")).titles, ["Leather Sneakerz"]);
      assert.deepEqual((await find("trainerz")).titles, [], "no group yet");
      assert.deepEqual(await predict("trainerz"), []);

      const group = await s.ok("POST", "/search/synonyms", { name: "Footwear", terms: ["Sneakerz", " TRAINERZ "] }, 201);
      assert.deepEqual([group.name, group.terms, group.enabled], ["Footwear", ["sneakerz", "trainerz"], true]);
      assert.deepEqual((await s.ok("GET", "/search/synonyms")).synonyms.map((g: Json) => g.id), [group.id]);

      const found = await find("trainerz");
      assert.deepEqual(found.titles, ["Leather Sneakerz"], "the draft sneakers are never found");
      assert.equal(found.total, 1);
      assert.deepEqual(await predict("trainerz"), ["Leather Sneakerz"]);
      assert.deepEqual((await find("sneakerz")).titles, ["Leather Sneakerz"], "and the other way round");
      assert.deepEqual((await find("Trainerz leather")).titles, ["Leather Sneakerz"], "a word beside the synonym still has to match");
      assert.deepEqual((await find("trainerz zzznomatch")).titles, []);

      const off = await s.ok("PATCH", `/search/synonyms/${group.id}`, { enabled: false });
      assert.equal(off.enabled, false);
      assert.deepEqual((await find("trainerz")).titles, []);
      assert.deepEqual(await predict("trainerz"), []);
      await s.ok("PATCH", `/search/synonyms/${group.id}`, { enabled: true, terms: ["sneakerz", "trainerz", "kickz"] });
      assert.deepEqual((await find("kickz")).titles, ["Leather Sneakerz"]);

      assert.deepEqual(await s.ok("DELETE", `/search/synonyms/${group.id}`), { id: group.id, deleted: true });
      assert.deepEqual((await find("trainerz")).titles, []);
      assert.deepEqual(await predict("kickz"), []);
      assert.equal((await s.admin("DELETE", `/search/synonyms/${group.id}`)).status, 404);
      assert.equal((await s.admin("PATCH", `/search/synonyms/${group.id}`, { enabled: true })).status, 404);
    });

    test("a phrase term matches as a run of words, and a draft or unpublished product is not found through any term", async () => {
      const group = await s.ok("POST", "/search/synonyms", { terms: ["sneakerz", "speed shoes", "hiddenz draft"] }, 201);
      assert.equal(group.name, "sneakerz / speed shoes / hiddenz draft");
      assert.deepEqual((await find("speed shoes")).titles, ["Leather Sneakerz"]);
      assert.deepEqual((await find("fast speed shoes")).titles, [], "fast has to match too");
      assert.deepEqual((await find("hiddenz draft")).titles, ["Leather Sneakerz"]);
      assert.deepEqual((await find("sneakerz")).titles, ["Leather Sneakerz"]);
      // A product published later is not shown until its time.
      await s.t_pool_rows("update base.cm__products set published_at = now() + interval '1 day' where id = $1", [made.sneakers]);
      assert.deepEqual((await find("speed shoes")).titles, []);
      await s.t_pool_rows("update base.cm__products set published_at = null where id = $1", [made.sneakers]);
      await s.ok("DELETE", `/search/synonyms/${group.id}`);
    });

    test("a request without rules reads them in one statement and nothing else changes", async () => {
      const r = await find("runwordx");
      assert.equal(r.statements.filter((q) => q.includes("cm__search_")).length, 1);
      assert.deepEqual(r.titles, ["Runwordx Shorts", "Runwordx Socks"]);
    });

    test("a group is capped at 20 terms and a shop at 250 groups", async () => {
      assert.equal((await s.admin("POST", "/search/synonyms", { terms: Array.from({ length: 21 }, (_, i) => `t${i}`) })).status, 400);
      await s.t_pool_rows(`insert into base.cm__search_synonyms (org_id, id, name, terms)
        select $1, gen_random_uuid(), 'g' || i, array['cap' || i, 'capp' || i] from generate_series(1, 250) i`, [s.orgId]);
      const over = await s.admin("POST", "/search/synonyms", { terms: ["one", "two"] });
      assert.equal(over.status, 422, JSON.stringify(over.json));
      await s.t_pool_rows("delete from base.cm__search_synonyms where org_id = $1", [s.orgId]);
      await s.ok("POST", "/search/synonyms", { terms: ["one", "two"] }, 201);
      await s.t_pool_rows("delete from base.cm__search_synonyms where org_id = $1", [s.orgId]);
    });
  });

  describe("product boosts", () => {
    const boost = (query: string, keys: string[], extra: Json = {}) => s.ok("POST", "/search/boosts", { query, productIds: keys.map((k) => made[k]), ...extra });

    test("a pinned product is first, ahead of organically higher-ranked matches, listed once, then the organic order", async () => {
      assert.deepEqual((await find("runwordx")).titles, ["Runwordx Shorts", "Runwordx Socks"]);
      const rule = await boost("  RunWordX ", ["runB"]);
      assert.deepEqual([rule.query, rule.productIds, rule.enabled], ["runwordx", [made.runB], true]);
      assert.deepEqual((await find("runwordx")).titles, ["Runwordx Socks", "Runwordx Shorts"]);
      assert.deepEqual(await predict("RUNWORDX"), ["Runwordx Socks", "Runwordx Shorts"]);

      // Pins come in their configured order, and a pin that does not match the words is listed, once.
      const again = await boost("runwordx", ["other", "runB"]);
      assert.equal(again.id, rule.id, "one rule per query");
      assert.deepEqual((await find("runwordx")).titles, ["Trail Shoe", "Runwordx Socks", "Runwordx Shorts"]);
      assert.equal((await find("runwordx")).total, 3);
      assert.deepEqual(await predict("runwordx"), ["Trail Shoe", "Runwordx Socks", "Runwordx Shorts"]);
      // The rule is for the whole query only.
      assert.deepEqual((await find("runwordx socks")).titles, ["Runwordx Socks"]);
      const listed = (await s.ok("GET", "/search/boosts")).boosts;
      assert.deepEqual(listed.map((b: Json) => [b.query, b.products.map((p: Json) => p.title)]), [["runwordx", ["Trail Shoe", "Runwordx Socks"]]]);
    });

    test("pages and cursors follow the boosted order", async () => {
      const page1 = await s.gql(`{ search(query: "runwordx", first: 2, types: [PRODUCT]) { pageInfo { hasNextPage endCursor } nodes { ... on Product { title } } } }`);
      assert.deepEqual(titles(page1.data.search.nodes), ["Trail Shoe", "Runwordx Socks"]);
      const after = page1.data.search.pageInfo.endCursor;
      const page2 = await s.gql(`{ search(query: "runwordx", first: 2, after: ${JSON.stringify(after)}, types: [PRODUCT]) { nodes { ... on Product { title } } } }`);
      assert.deepEqual(titles(page2.data.search.nodes), ["Runwordx Shorts"]);
    });

    test("an explicit sort, a reversed search, and the filters of the search are not overridden", async () => {
      assert.deepEqual((await find("runwordx", "sortKey: PRICE")).titles, ["Runwordx Socks", "Runwordx Shorts"], "by price, the pin that is not a match is not listed");
      assert.deepEqual((await find("runwordx", "sortKey: PRICE, reverse: true")).titles, ["Runwordx Shorts", "Runwordx Socks"]);
      assert.deepEqual((await find("runwordx", "reverse: true")).titles, ["Runwordx Socks", "Runwordx Shorts"], "a reversed relevance search is not pinned");
      // Trail Shoe is another vendor: a vendor filter still holds it back.
      assert.deepEqual((await find("runwordx", `productFilters: [{ productVendor: "Acme" }]`)).titles, ["Runwordx Socks", "Runwordx Shorts"]);
    });

    test("a pinned draft or unpublished product is never listed, and neither is a deleted one", async () => {
      await boost("runwordx", ["draft", "other", "runA"]);
      assert.deepEqual((await find("runwordx")).titles, ["Trail Shoe", "Runwordx Shorts", "Runwordx Socks"]);
      assert.deepEqual(await predict("runwordx"), ["Trail Shoe", "Runwordx Shorts", "Runwordx Socks"]);
      await s.t_pool_rows("update base.cm__products set status = 'archived' where id = $1", [made.other]);
      assert.deepEqual((await find("runwordx")).titles, ["Runwordx Shorts", "Runwordx Socks"]);
      await s.t_pool_rows("update base.cm__products set status = 'active' where id = $1", [made.other]);
      await s.t_pool_rows("update base.cm__products set published_at = now() + interval '1 day' where id = $1", [made.other]);
      assert.deepEqual((await find("runwordx")).titles, ["Runwordx Shorts", "Runwordx Socks"]);
      await s.t_pool_rows("update base.cm__products set published_at = null where id = $1", [made.other]);
    });

    test("every pinned product must belong to the shop; a rule is capped at 20 products and a shop at 250 rules", async () => {
      const bad = await s.admin("POST", "/search/boosts", { query: "runwordx", productIds: [made.runA, randomUUID()] });
      assert.equal(bad.status, 422, JSON.stringify(bad.json));
      assert.equal((await s.admin("POST", "/search/boosts", { query: "runwordx", productIds: Array.from({ length: 21 }, () => randomUUID()) })).status, 400);
      await s.t_pool_rows(`insert into base.cm__search_boosts (org_id, id, query_normalized, product_ids)
        select $1, gen_random_uuid(), 'cap' || i, array[$2::uuid] from generate_series(1, 248) i`, [s.orgId, made.runA]);
      assert.equal((await s.admin("POST", "/search/boosts", { query: "one more", productIds: [made.runA] })).status, 200, "250th rule");
      assert.equal((await s.admin("POST", "/search/boosts", { query: "too many", productIds: [made.runA] })).status, 422);
      assert.equal((await s.admin("POST", "/search/boosts", { query: "one more", productIds: [made.runB] })).status, 200, "a rule that exists may still change");
      await s.t_pool_rows("delete from base.cm__search_boosts where query_normalized like 'cap%' or query_normalized in ('one more', 'too many')");
    });

    test("a disabled or deleted rule stops pinning", async () => {
      const rule = await boost("runwordx", ["runB"], { enabled: false });
      assert.deepEqual((await find("runwordx")).titles, ["Runwordx Shorts", "Runwordx Socks"]);
      await boost("runwordx", ["runB"]);
      assert.deepEqual((await find("runwordx")).titles, ["Runwordx Socks", "Runwordx Shorts"]);
      assert.deepEqual(await s.ok("DELETE", `/search/boosts/${rule.id}`), { id: rule.id, deleted: true });
      assert.deepEqual((await find("runwordx")).titles, ["Runwordx Shorts", "Runwordx Socks"]);
      assert.equal((await s.admin("DELETE", `/search/boosts/${rule.id}`)).status, 404);
    });
  });

  test("the governed actions are known to the Admin and to a scoped staff key", async () => {
    const { staffNeeds } = await import("../governance/staff-scopes.ts");
    for (const a of ["synonym_create", "synonym_update", "synonym_delete", "boost_upsert", "boost_delete"]) assert.deepEqual(staffNeeds(`cm.search.${a}`), [["write_products"]]);
  });
});

test("the restricted app role sees, changes and searches with only its own shop's synonyms and boosts", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "smx_rls");
  const [a, b] = [randomUUID(), randomUUID()];
  for (const org of [a, b]) {
    await seedShop(admin.db, { orgId: org });
    await admin.db.insert(products).values({ orgId: org, id: randomUUIDv7(), legacyId: 200n, handle: "sneakers", title: "Leather Sneakerz" });
  }
  const pinned = (await admin.pool.query("select id from base.cm__products where org_id = $1 and handle = 'sneakers'", [a])).rows[0].id as string;
  const synonym = await withTx(app.db, (tx) => createSynonym(tx, a, { terms: ["sneakerz", "trainerz"], enabled: true }), { orgId: a });
  const boost = await withTx(app.db, (tx) => upsertBoost(tx, a, { query: "tee", productIds: [pinned], enabled: true }), { orgId: a });

  // A, bound as A, reads its rules and its search finds through the synonym.
  const searchAs = (org: string, search: string) => withTx(app.db, async (tx) => {
    const rules = await loadSearchRules(tx, org);
    const q: ProductListQuery = { search, ...applyRules(rules, search, true) };
    return [...(await createCatalogPort(tx, org).listWindow(q, { take: "start", count: 10 })).at.values()].length;
  }, { orgId: org });
  assert.equal(await searchAs(a, "trainerz"), 1);
  assert.equal(await searchAs(b, "trainerz"), 0, "A's synonym group does not widen B's search");
  assert.equal(await searchAs(b, "sneakerz"), 1);

  // B, bound as B, sees, changes and deletes nothing of A's, whatever statement it writes.
  await withTx(app.db, async (tx) => {
    assert.deepEqual((await listSynonyms(tx, b)).synonyms, []);
    assert.deepEqual((await listBoosts(tx, b)).boosts, []);
    assert.deepEqual(await loadSearchRules(tx, b), { synonyms: [], boosts: new Map() });
    assert.deepEqual((await tx.execute(sql`select id from base.cm__search_synonyms where org_id = ${a}`)).rows, []);
    assert.deepEqual((await tx.execute(sql`select id from base.cm__search_boosts where org_id = ${a}`)).rows, []);
    assert.equal((await tx.execute(sql`update base.cm__search_synonyms set enabled = false where org_id = ${a}`)).rowCount, 0);
    assert.equal((await tx.execute(sql`delete from base.cm__search_boosts where org_id = ${a}`)).rowCount, 0);
    await assert.rejects(updateSynonym(tx, b, synonym.id, { enabled: false }), { status: 404 });
    await assert.rejects(deleteSynonym(tx, b, synonym.id), { status: 404 });
    await assert.rejects(deleteBoost(tx, b, boost.id), { status: 404 });
    await assert.rejects(upsertBoost(tx, b, { query: "tee", productIds: [pinned], enabled: true }), { status: 422 }, "A's product is not B's to pin");
  }, { orgId: b });
  // A row written for A while B is bound is refused by the policy, and with no org bound the role reads nothing.
  await assert.rejects(withTx(app.db, (tx) => createSynonym(tx, a, { terms: ["x1", "x2"] }), { orgId: b }));
  await assert.rejects(withTx(app.db, (tx) => tx.execute(sql`insert into base.cm__search_boosts (org_id, id, query_normalized, product_ids) values (${a}, ${randomUUID()}, 'smuggled', array[${pinned}::uuid])`), { orgId: b }));
  assert.deepEqual((await app.pool.query("select id from base.cm__search_synonyms")).rows, []);
  assert.deepEqual((await app.pool.query("select id from base.cm__search_boosts")).rows, []);
  // The policy is forced, and the role can neither bypass it nor own the tables.
  const { rows } = await admin.pool.query(`select c.relname, c.relrowsecurity, c.relforcerowsecurity,
      (select count(*) from pg_policy p where p.polrelid = c.oid and p.polname = 'tenant_org') as policies
    from pg_class c where c.relnamespace = 'base'::regnamespace and c.relname in ('cm__search_synonyms', 'cm__search_boosts') order by 1`);
  assert.deepEqual(rows.map((r) => [r.relname, r.relrowsecurity, r.relforcerowsecurity, Number(r.policies)]), [["cm__search_boosts", true, true, 1], ["cm__search_synonyms", true, true, 1]]);
  // Each of A's rows is still there, untouched.
  assert.deepEqual((await admin.pool.query("select org_id, enabled from base.cm__search_synonyms")).rows, [{ org_id: a, enabled: true }]);
  assert.deepEqual((await admin.pool.query("select org_id, query_normalized from base.cm__search_boosts")).rows, [{ org_id: a, query_normalized: "tee" }]);
});
