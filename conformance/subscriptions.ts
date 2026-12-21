// Replays the selling-plan fixtures in conformance/subscriptions/*.json. Unlike conformance/run.ts these are not recorded from mock.shop (it has no
// menus, redirects, metaobjects, metafields or filters to record): each response is written by hand in the exact shape Shopify documents,
// against the rows in setup.sql. The harness loads those rows, replays the requests, compares, and removes the rows again.
//
// Usage: DATABASE_URL=... node conformance/subscriptions.ts   (server on CONFORMANCE_URL, default http://localhost:4318, same database)
// `{{ORIGIN}}` in a fixture response stands for the server's STOREFRONT_ORIGIN (default http://localhost:3000).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { findOrgByStorefrontToken } from "../src/catalog/port.ts";
import { createDb } from "../src/db/client.ts";
import { firstDiff, show } from "./lib/diff.ts";

const base = process.env.CONFORMANCE_URL ?? `http://localhost:${process.env.PORT ?? 4318}`;
const token = process.env.STOREFRONT_TOKEN ?? "prototype-not-a-secret";
const origin = process.env.STOREFRONT_ORIGIN ?? "http://localhost:3000";
const dir = new URL("./subscriptions/", import.meta.url);
type Fixture = { op: string; source: string; query: string; variables: Record<string, unknown>; response: { data: unknown } };

// The plans go to the shop STOREFRONT_TOKEN names, found by the engine's own rule. "The first row of cm__shops" was another shop as soon as a second
// one existed and a suite (discovery's setup.sql) had updated a row, which moves it in the heap.
const lookup = createDb(process.env.DATABASE_URL!);
const shop = await findOrgByStorefrontToken(lookup.db, createHash("sha256").update(token).digest("hex"));
await lookup.pool.end();
if (!shop) {
  console.error("No enabled shop has the storefront token in STOREFRONT_TOKEN (default prototype-not-a-secret)");
  process.exit(2);
}
const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const sqlOf = (file: string) => readFileSync(new URL(file, dir), "utf8").replaceAll(":org", `'${shop.orgId}'`);

let failed = 0;
let ran = 0;
try {
  await client.query(sqlOf("teardown.sql"));
  await client.query(sqlOf("setup.sql"));
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    const fixture = JSON.parse(readFileSync(new URL(file, dir), "utf8")) as Fixture;
    const want = JSON.parse(JSON.stringify(fixture.response).replaceAll("{{ORIGIN}}", origin)) as { data: unknown };
    ran++;
    let outcome: string;
    try {
      const res = await fetch(`${base}/api/2026-10/graphql.json`, {
        method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": token },
        body: JSON.stringify({ query: fixture.query, variables: fixture.variables }),
      });
      const got = (await res.json()) as { data?: unknown; errors?: unknown };
      const diff = got.errors ? { path: "errors", expected: undefined, actual: got.errors } : firstDiff(want, { data: got.data });
      outcome = diff ? `FAIL  ${diff.path}  expected ${show(diff.expected)}  actual ${show(diff.actual)}` : "PASS";
      if (diff) failed++;
    } catch (e) {
      failed++;
      outcome = `FAIL  request error: ${(e as Error).message}`;
    }
    console.log(`${fixture.op.padEnd(30)} ${file.padEnd(34)} ${outcome}`);
  }
} finally {
  await client.query(sqlOf("teardown.sql"));
  await client.end();
}
console.log(`\n${ran - failed} passed, ${failed} failed, ${ran} selling-plan fixtures against ${base}`);
process.exit(failed ? 1 : 0);
