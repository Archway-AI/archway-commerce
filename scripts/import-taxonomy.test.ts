// The taxonomy import: how a categories file is read, and a round trip into a real database (twice, then through the command line).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { gzipSync } from "node:zlib";
import { seedShop, testDatabase } from "../src/checkout/test-support.ts";
import { products } from "../src/db/schema.ts";
import { eq } from "drizzle-orm";
import { importCategories, parseCategories } from "./import-taxonomy.ts";

const GID = "gid://shopify/TaxonomyCategory/";
// The order of a real file is by name, so a child can come before its parent.
const SAMPLE = `# Shopify Product Taxonomy - Categories: sample
# Format: {GID} : {Ancestor name} > ... > {Category name}

${GID}aa-2-1                : Apparel & Accessories > Clothing Accessories > Arm Warmers & Sleeves
${GID}aa                     : Apparel & Accessories
${GID}aa-2                   : Apparel & Accessories > Clothing Accessories
${GID}hg                     : Home & Garden
${GID}hg-3                   : Home & Garden > Kitchen & Dining
${GID}hg-3-4                 : Home & Garden > Kitchen & Dining > Tableware
${GID}hg-3-4-12              : Home & Garden > Kitchen & Dining > Tableware > Drinkware
${GID}hg-3-4-12-7            : Home & Garden > Kitchen & Dining > Tableware > Drinkware > Mugs & Cups
`;

describe("parseCategories", () => {
  test("takes the id without the gid, the last path segment as the name, and the id minus its last number as the parent", () => {
    const byId = new Map(parseCategories(SAMPLE).map((c) => [c.id, c]));
    assert.equal(byId.size, 8);
    assert.deepEqual(byId.get("aa"), { id: "aa", name: "Apparel & Accessories", parentId: null });
    assert.deepEqual(byId.get("aa-2-1"), { id: "aa-2-1", name: "Arm Warmers & Sleeves", parentId: "aa-2" });
    assert.deepEqual(byId.get("hg-3-4-12-7"), { id: "hg-3-4-12-7", name: "Mugs & Cups", parentId: "hg-3-4-12" });
  });

  test("lists every parent before its children, even when the file does not", () => {
    const seen = new Set<string>();
    for (const c of parseCategories(SAMPLE)) {
      assert.ok(c.parentId === null || seen.has(c.parentId), `${c.id} came before ${c.parentId}`);
      seen.add(c.id);
    }
  });

  test("skips comments and blank lines and reads CRLF", () => {
    assert.equal(parseCategories(SAMPLE.replaceAll("\n", "\r\n")).length, 8);
    assert.deepEqual(parseCategories("# only a comment\n\n"), []);
  });

  test("fails loudly when a parent is missing, an id repeats, or a line is not a category", () => {
    assert.throws(() => parseCategories(`${GID}aa : Apparel\n${GID}aa-2-1 : Apparel > Clothing > Arm Warmers\n`), /aa-2-1.*aa-2/);
    assert.throws(() => parseCategories(`${GID}aa : Apparel\n${GID}aa : Apparel again\n`), /aa.*twice|duplicate/i);
    assert.throws(() => parseCategories("not a category\n"), /Line 1/);
    assert.throws(() => parseCategories(`${GID}aa : \n`), /Line 1/);
  });
});

describe("importing into a database", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let orgId: string;
  const rows = async () => (await t.pool.query("select id, name, parent_id, xmin::text from base.cm__taxonomy_categories where org_id = $1 order by id", [orgId])).rows;
  const run = async (text: string) => {
    const client = await t.pool.connect();
    try { return await importCategories(client, orgId, parseCategories(text)); } finally { client.release(); }
  };

  before(async () => {
    t = await testDatabase("tax");
    orgId = (await seedShop(t.db)).orgId;
  });
  after(async () => { await t.drop(); });

  test("writes every category, and a second import changes nothing", async () => {
    assert.deepEqual(await run(SAMPLE), { added: 8, changed: 0, unchanged: 0 });
    const first = await rows();
    assert.equal(first.length, 8);
    assert.deepEqual(first.find((r) => r.id === "aa-2-1"), { id: "aa-2-1", name: "Arm Warmers & Sleeves", parent_id: "aa-2", xmin: first.find((r) => r.id === "aa-2-1")!.xmin });

    assert.deepEqual(await run(SAMPLE), { added: 0, changed: 0, unchanged: 8 });
    assert.deepEqual(await rows(), first, "same rows, none rewritten");
  });

  test("a product's category resolves to an imported id and not to an unknown one", async () => {
    await t.db.update(products).set({ categoryId: "aa-2-1" }).where(eq(products.orgId, orgId));
    const [row] = await t.db.select().from(products).where(eq(products.orgId, orgId));
    assert.equal(row.categoryId, "aa-2-1");
    await assert.rejects(t.db.update(products).set({ categoryId: "aa-9-9" }).where(eq(products.orgId, orgId)), /./);
  });

  test("a renamed or moved category is updated, and nothing is written when a later batch fails", async () => {
    const renamed = SAMPLE.replace("Mugs & Cups", "Mugs");
    assert.deepEqual(await run(renamed), { added: 0, changed: 1, unchanged: 7 });
    assert.equal((await rows()).find((r) => r.id === "hg-3-4-12-7")?.name, "Mugs");

    const before = await rows();
    const client = await t.pool.connect();
    try {
      // One batch per row here. The second row's parent is nowhere, so the table refuses it and the first row goes with it.
      await assert.rejects(importCategories(client, orgId, [
        { id: "zz", name: "Zed", parentId: null }, { id: "zz-1-1", name: "Orphan", parentId: "zz-1" },
      ], 1), /foreign key|violates/i);
    } finally { client.release(); }
    assert.deepEqual(await rows(), before);
  });

  describe("the command", () => {
    const dir = mkdtempSync(join(tmpdir(), "taxonomy-test-"));
    const plain = join(dir, "categories.en.txt");
    const zipped = join(dir, "categories.en.txt.gz");
    writeFileSync(plain, SAMPLE);
    writeFileSync(zipped, gzipSync(SAMPLE));
    const cli = (args: string[], env: Record<string, string> = {}) => {
      const { DATABASE_URL: _ignored, ...inherited } = process.env;
      return spawnSync(process.execPath, ["scripts/import-taxonomy.ts", ...args], { env: { ...inherited, ...env }, encoding: "utf8" });
    };

    test("--dry-run parses and counts, needs no database, and writes nothing", async () => {
      const before = await rows();
      const res = cli(["--org", orgId, "--file", plain, "--dry-run"], { DATABASE_URL: t.url });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /8 categories/);
      assert.deepEqual(await rows(), before);
      assert.equal(cli(["--org", orgId, "--file", plain, "--dry-run"]).status, 0);
    });

    test("imports a .txt.gz into the org named, and never prints the database URL", async () => {
      const other = (await seedShop(t.db)).orgId;
      const res = cli(["--org", other, "--file", zipped], { DATABASE_URL: t.url });
      assert.equal(res.status, 0, res.stderr);
      assert.match(res.stdout, /8 added/);
      assert.ok(!res.stdout.includes(t.url) && !res.stderr.includes(t.url) && !res.stdout.includes("dev@"));
      const count = (await t.pool.query("select count(*)::int as n from base.cm__taxonomy_categories where org_id = $1", [other])).rows[0].n;
      assert.equal(count, 8);
    });

    test("--org is required and must be a uuid; an unknown org and an unknown flag are refused", () => {
      for (const args of [["--file", plain], ["--org", "not-a-uuid", "--file", plain], ["--org", orgId, "--file", plain, "--wat"]]) {
        const res = cli(args, { DATABASE_URL: t.url });
        assert.notEqual(res.status, 0, args.join(" "));
        assert.ok(!res.stderr.includes(t.url));
      }
      const unknown = cli(["--org", "00000000-0000-4000-8000-0000000000ff", "--file", plain], { DATABASE_URL: t.url });
      assert.notEqual(unknown.status, 0);
      assert.match(unknown.stderr, /org/i);
    });

    test("a file with a missing parent is refused before anything is written", () => {
      const broken = join(dir, "broken.txt");
      writeFileSync(broken, `${GID}aa : A\n${GID}aa-2-1 : A > B > C\n`);
      const res = cli(["--org", orgId, "--file", broken, "--dry-run"]);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /aa-2/);
    });
  });
});
