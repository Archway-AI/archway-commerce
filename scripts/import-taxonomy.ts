// Imports Shopify's standard product taxonomy (github.com/Shopify/product-taxonomy, MIT) into cm__taxonomy_categories for one org.
// Usage: DATABASE_URL=... node scripts/import-taxonomy.ts --org <uuid> [--file categories.en.txt[.gz]] [--dry-run]
// Without --file it downloads the pinned release. --dry-run parses and checks the file and writes nothing (it needs no database).
// Rerunning is safe: a row that already holds the same name and parent is not written. See docs/taxonomy.md.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import pg from "pg";

export const SOURCE_URL = "https://github.com/Shopify/product-taxonomy/releases/download/v2026-11/categories.en.txt.gz";
const BATCH = 5000;

export type Category = { id: string; name: string; parentId: string | null };

// `gid://shopify/TaxonomyCategory/aa-2-1 : Apparel & Accessories > Clothing Accessories > Arm Warmers & Sleeves`
const LINE = /^gid:\/\/shopify\/TaxonomyCategory\/([a-z0-9]+(?:-\d+)*)\s+:\s+(.+)$/;
const depth = (id: string) => id.split("-").length;

/**
 * The categories of a categories.en.txt, parents before children. The table keeps the id without the gid prefix and the leaf name
 * (the last path segment); the parent is the id minus its last number ("aa-2-1" -> "aa-2"). Throws on a line it cannot read, a repeated
 * id, or a parent that is not in the file.
 */
export function parseCategories(text: string): Category[] {
  const byId = new Map<string, Category>();
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const match = LINE.exec(line);
    const name = match?.[2].split(" > ").pop()?.trim();
    if (!match || !name) throw new Error(`Line ${index + 1} is not a category: ${line.slice(0, 80)}`);
    const id = match[1];
    if (byId.has(id)) throw new Error(`Line ${index + 1}: category ${id} appears twice`);
    byId.set(id, { id, name, parentId: id.includes("-") ? id.slice(0, id.lastIndexOf("-")) : null });
  });
  for (const { id, parentId } of byId.values()) {
    if (parentId !== null && !byId.has(parentId)) throw new Error(`Category ${id} has parent ${parentId}, which is not in the file`);
  }
  return [...byId.values()].sort((a, b) => depth(a.id) - depth(b.id));
}

/** Upserts `categories` (parents first) in one transaction, `batch` rows to a statement. A row that is already right is not written. */
export async function importCategories(client: pg.PoolClient | pg.Client, orgId: string, categories: Category[], batch = BATCH) {
  const counts = { added: 0, changed: 0, unchanged: 0 };
  await client.query("begin");
  try {
    for (let i = 0; i < categories.length; i += batch) {
      const rows = categories.slice(i, i + batch);
      const { rows: written } = await client.query<{ added: boolean }>(
        `insert into base.cm__taxonomy_categories as t (org_id, id, name, parent_id)
         select $1::uuid, x.id, x.name, x.parent_id from unnest($2::text[], $3::text[], $4::text[]) as x(id, name, parent_id)
         on conflict (org_id, id) do update set name = excluded.name, parent_id = excluded.parent_id
           where (t.name, t.parent_id) is distinct from (excluded.name, excluded.parent_id)
         returning (xmax = 0) as added`,
        [orgId, rows.map((c) => c.id), rows.map((c) => c.name), rows.map((c) => c.parentId)],
      );
      const added = written.filter((r) => r.added).length;
      counts.added += added;
      counts.changed += written.length - added;
      counts.unchanged += rows.length - written.length;
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback");
    throw error;
  }
  return counts;
}

async function readSource(file: string | undefined): Promise<string> {
  if (file) {
    const bytes = readFileSync(file);
    return (file.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("utf8");
  }
  const res = await fetch(SOURCE_URL);
  if (!res.ok) throw new Error(`Downloading ${SOURCE_URL} failed: HTTP ${res.status}`);
  return gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8");
}

async function main() {
  const { values } = parseArgs({ options: { org: { type: "string" }, file: { type: "string" }, "dry-run": { type: "boolean" } }, strict: true });
  const orgId = values.org;
  if (!orgId || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(orgId)) throw new Error("--org <uuid> is required");

  const started = Date.now();
  const categories = parseCategories(await readSource(values.file));
  const roots = categories.filter((c) => c.parentId === null).length;
  console.log(`${categories.length} categories (${roots} top level, ${depth(categories.at(-1)?.id ?? "x")} levels) read in ${Date.now() - started} ms`);
  if (values["dry-run"]) return console.log("Dry run: nothing written.");

  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rowCount } = await client.query("select 1 from base.orgs where id = $1", [orgId]);
    if (!rowCount) throw new Error(`Org ${orgId} does not exist in this database`);
    const { added, changed, unchanged } = await importCategories(client, orgId, categories);
    console.log(`Imported for org ${orgId}: ${added} added, ${changed} changed, ${unchanged} unchanged, ${Date.now() - started} ms in all.`);
  } finally {
    await client.end();
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Import failed");
    process.exitCode = 1;
  });
}
