// Replays the discovery fixtures in conformance/discovery/*.json. Unlike conformance/run.ts these are not recorded from mock.shop (it has no
// menus, redirects, metaobjects, metafields or filters to record): each response is written by hand in the exact shape Shopify documents,
// against the rows in setup.sql. The harness loads those rows, replays the requests, compares, and removes the rows again.
//
// Usage: DATABASE_URL=... node conformance/discovery.ts   (server on CONFORMANCE_URL, default http://localhost:4318, same database)
// `{{ORIGIN}}` in a fixture response stands for the server's STOREFRONT_ORIGIN (default http://localhost:3000).
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";
import { firstDiff, show } from "./lib/diff.ts";
import { API_VERSION } from "../src/http/api-version.ts";

const base = process.env.CONFORMANCE_URL ?? `http://localhost:${process.env.PORT ?? 4318}`;
const token = process.env.STOREFRONT_TOKEN ?? "prototype-not-a-secret";
const origin = process.env.STOREFRONT_ORIGIN ?? "http://localhost:3000";
const dir = new URL("./discovery/", import.meta.url);
type Fixture = { op: string; source: string; query: string; variables: Record<string, unknown>; response: { data: unknown } };

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
const { rows: [shop] } = await client.query<{ org_id: string }>(
  "select org_id from base.cm__shops where storefront_token_sha256 = $1", [createHash("sha256").update(token).digest("hex")]);
if (!shop) {
  await client.end();
  throw new Error("The supplied storefront token has no conformance shop");
}
const sqlOf = (file: string) => readFileSync(new URL(file, dir), "utf8").replaceAll(":org", `'${shop.org_id}'`);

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
      const res = await fetch(`${base}/api/${API_VERSION}/graphql.json`, {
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
console.log(`\n${ran - failed} passed, ${failed} failed, ${ran} discovery fixtures against ${base}`);
process.exit(failed ? 1 : 0);
