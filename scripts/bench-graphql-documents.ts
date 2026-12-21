// Where a GraphQL request's time goes: parse and validate against the whole request, for the operations real clients send.
// Storefront: the recorded Shopify requests in conformance/fixtures. Admin: the documents the admin GraphQL tests send through @shopify/admin-api-client.
// Customer Account: the recorded vercel/shop and Hydrogen documents in conformance/customer-account/fixtures.
// Each operation runs in-process through the real app, one request at a time; parse and validate are timed alone on the same text and schema.
// Usage: DATABASE_URL=postgres://127.0.0.1/<a database seeded by scripts/seed-mockshop.ts> node scripts/bench-graphql-documents.ts [--rounds 30] [--out file.json]
// It writes to that database (carts, a key, a customer), so point it at a database of your own.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { validate } from "graphql";
import type { GraphQLSchema } from "graphql";
import { adminGraphqlSchema } from "../src/admin-graphql/schema.ts";
import { FakeStripe, fakeDeps, seedShop } from "../src/checkout/test-support.ts";
import { customerAccountSchema } from "../src/customer/graphql.ts";
import { customerApp, newClient, signIn, SHOP_ID } from "../src/customer/test-support.ts";
import { createDb } from "../src/db/client.ts";
import { createKey } from "../src/governance/keys.ts";
import { API_VERSION } from "../src/http/api-version.ts";
import { parseBounded } from "../src/http/query-budget.ts";
import { setLogSink } from "../src/ops/log.ts";
import { buildSchema } from "../src/schema.ts";
import { loadStorefrontQueries } from "../conformance/lib/oracle.ts";
import { createApp } from "../src/server.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL to a database of your own, seeded by scripts/seed-mockshop.ts");
const arg = (name: string) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const ROUNDS = Number(arg("--rounds") ?? 30);
const OUT = arg("--out");
const DEMO_ORG = "00000000-0000-4000-8000-000000000001";
const STOREFRONT_TOKEN = "prototype-not-a-secret";

setLogSink(() => {});
const { db, pool } = createDb(url, 10);
const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

type Op = { api: "storefront" | "admin" | "customer"; name: string; query: string; variables: Record<string, unknown>; send: () => Promise<Response> };

const ms = (ns: bigint) => Number(ns) / 1e6;
const time = async (fn: () => unknown) => { const t = process.hrtime.bigint(); await fn(); return ms(process.hrtime.bigint() - t); };
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

const post = (app: { request: (path: string, init: RequestInit) => Response | Promise<Response> }, path: string, headers: Record<string, string>, query: string, variables: Record<string, unknown>) =>
  async () => app.request(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ query, variables }) });

// Storefront.
const shopApp = await createApp(db, fakeDeps(new FakeStripe()));
const storefrontPath = `/api/${API_VERSION}/graphql.json`;
const ops: Op[] = [];
for (const f of loadStorefrontQueries()) {
  if (!f.path.includes("graphql.json")) continue;
  const variables = f.variables ?? {};
  ops.push({ api: "storefront", name: f.file.replace(/\.json$/, ""), query: f.query, variables, send: post(shopApp, storefrontPath, { "x-shopify-storefront-access-token": STOREFRONT_TOKEN }, f.query, variables) });
}

// Admin: every literal document the admin GraphQL tests send (no ${} interpolation), with the variables they need left out, so a document that
// declares a required variable is answered by the variable check before execution. Those are kept: real clients send them too, and they are timed.
const owner = await createKey(db, { orgId: DEMO_ORG, kind: "person", role: "owner", display: "bench" });
const adminPath = `/admin/api/${API_VERSION}/graphql.json`;
const adminDocs = [...new Set([...read("src/admin-graphql/admin-graphql.test.ts").matchAll(/request\(`((?:query|mutation)[^`]*)`/g)].map((m) => m[1]).filter((q) => !q.includes("${")))];
adminDocs.forEach((query, i) => {
  const name = /^(?:query|mutation)\s*(\w*)/.exec(query)?.[1] || `${query.trimStart().split(/\s/)[0]}-${i}`;
  ops.push({ api: "admin", name, query, variables: {}, send: post(shopApp, adminPath, { "x-shopify-access-token": owner.key }, query, {}) });
});

// Customer Account: a signed-in customer of a fresh shop.
const c = customerApp(db, new FakeStripe());
const shop = await seedShop(db);
const client = await newClient(db, shop.orgId);
const { tokens } = await signIn(c, client, `bench-${Date.now()}@example.com`);
const customerPath = `/${SHOP_ID}/account/customer/api/${API_VERSION}/graphql`;
for (const file of readdirSync(new URL("conformance/customer-account/fixtures/", root)).filter((f) => f.endsWith(".json")).sort()) {
  const f = JSON.parse(read(`conformance/customer-account/fixtures/${file}`)) as { kind: string; query: string; variables?: Record<string, unknown> };
  if (f.kind !== "graphql") continue;
  const variables = f.variables ?? {};
  ops.push({ api: "customer", name: file.replace(/\.json$/, ""), query: f.query, variables, send: post(c.app, customerPath, { authorization: tokens.access_token }, f.query, variables) });
}

const schemas: Record<Op["api"], GraphQLSchema> = { storefront: await buildSchema(), admin: await adminGraphqlSchema(), customer: await customerAccountSchema() };

type Row = { api: string; name: string; bytes: number; status: number; outcome: string; requestMs: number; parseMs: number; validateMs: number; share: number };
const rows: Row[] = [];
for (const op of ops) {
  const schema = schemas[op.api];
  const first = await op.send();
  const body = await first.json() as { data?: unknown; errors?: { extensions?: { code?: string } }[] };
  const outcome = body.errors?.length ? `error:${body.errors[0]?.extensions?.code ?? "?"}` : "data";
  for (let i = 0; i < 3; i++) { await (await op.send()).arrayBuffer(); parseBounded(op.query); }
  const request: number[] = [], parse: number[] = [], valid: number[] = [];
  for (let i = 0; i < ROUNDS; i++) {
    request.push(await time(async () => (await op.send()).arrayBuffer()));
    let doc!: ReturnType<typeof parseBounded>;
    parse.push(await time(() => { doc = parseBounded(op.query); }));
    valid.push(await time(() => validate(schema, doc)));
  }
  const row = { api: op.api, name: op.name, bytes: Buffer.byteLength(op.query), status: first.status, outcome, requestMs: median(request), parseMs: median(parse), validateMs: median(valid), share: 0 };
  row.share = (row.parseMs + row.validateMs) / row.requestMs;
  rows.push(row);
}

const fmt = (n: number) => n.toFixed(3);
const summary: Record<string, unknown> = {};
for (const api of ["storefront", "admin", "customer"] as const) {
  const mine = rows.filter((r) => r.api === api);
  const sum = (k: "requestMs" | "parseMs" | "validateMs", rs = mine) => rs.reduce((a, r) => a + r[k], 0);
  const executed = mine.filter((r) => r.outcome === "data");
  summary[api] = {
    operations: mine.length, answeredWithData: executed.length,
    medianRequestMs: median(mine.map((r) => r.requestMs)), medianParseMs: median(mine.map((r) => r.parseMs)), medianValidateMs: median(mine.map((r) => r.validateMs)),
    medianShare: median(mine.map((r) => r.share)),
    shareOfSummedRequestTime: (sum("parseMs") + sum("validateMs")) / sum("requestMs"),
    shareOfSummedRequestTimeDataOnly: executed.length ? (sum("parseMs", executed) + sum("validateMs", executed)) / sum("requestMs", executed) : null,
  };
}
console.log(["api", "name", "bytes", "status", "outcome", "request_ms", "parse_ms", "validate_ms", "share"].join("\t"));
for (const r of rows) console.log([r.api, r.name, r.bytes, r.status, r.outcome, fmt(r.requestMs), fmt(r.parseMs), fmt(r.validateMs), (r.share * 100).toFixed(1) + "%"].join("\t"));
console.log(JSON.stringify({ rounds: ROUNDS, summary }, null, 2));
if (OUT) writeFileSync(OUT, JSON.stringify({ rounds: ROUNDS, summary, rows }, null, 2));
await pool.end();
process.exit(0);
