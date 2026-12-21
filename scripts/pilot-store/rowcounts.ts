// Read-only: the number of rows of every cm__ table that has an org_id, for one org, as JSON. Compare two outputs to see that a run changed nothing.
// Usage: DATABASE_URL=... node scripts/pilot-store/rowcounts.ts [--org <uuid>]
import { parseArgs } from "node:util";
import pg from "pg";
import { DEFAULTS } from "./lib.ts";

export async function rowCounts(databaseUrl: string, orgId: string): Promise<Record<string, number>> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  try {
    const { rows: tables } = await pool.query<{ table_name: string }>(
      "select table_name from information_schema.columns where table_schema = 'base' and table_name like 'cm\\_\\_%' and column_name = 'org_id' order by table_name");
    const out: Record<string, number> = {};
    for (const { table_name } of tables) {
      const { rows: [row] } = await pool.query<{ n: number }>(`select count(*)::int as n from base."${table_name}" where org_id = $1`, [orgId]);
      out[table_name] = row.n;
    }
    // Versions move when a row is rewritten even if its count does not, so they are part of the comparison.
    for (const t of ["cm__products", "cm__variants", "cm__collections", "cm__pages", "cm__metaobjects", "cm__shops"]) {
      const { rows: [row] } = await pool.query<{ n: number }>(`select coalesce(sum(version), 0)::int as n from base."${t}" where org_id = $1`, [orgId]);
      out[`${t}.sum(version)`] = row.n;
    }
    return out;
  } finally {
    await pool.end();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { org: { type: "string", default: DEFAULTS.orgId } } });
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL");
  console.log(JSON.stringify(await rowCounts(url, values.org!), null, 1));
}
