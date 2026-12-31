// Toolsets, read query schemas, the CLI and the browser preflight, without a database: the tools are built from the manifest the engine serves.
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createServer as httpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, test } from "node:test";
import { TRAFFIC_BASES } from "../../../src/collect/metrics.ts";
import { operatorManifest } from "../../../src/events/manifest.ts";
import { FINANCIAL_STATUSES, FULFILLMENT_STATUSES, ORDER_SORTS, ORDER_STATUSES, RISK_LEVELS } from "../../../src/orders/queries.ts";
import { configFromEnv, ConfigError, parseToolsets, TOOLSETS } from "./config.ts";
import type { Toolset } from "./config.ts";
import type { Engine, EngineCall } from "./engine.ts";
import { startHttp } from "./http.ts";
import { problems } from "./validate.ts";
import { buildTools, CORE, toolsetOf } from "./tools.ts";
import type { OperatorManifest, Tool } from "./tools.ts";

const manifest = operatorManifest("/admin/v1/orgs/{orgId}") as OperatorManifest;
const calls: EngineCall[] = [];
const engine: Engine = { orgPath: "/admin/v1/orgs/x", link: (p) => p, async call(c) { calls.push(c); return { status: 200, body: {}, governanceRequest: null }; } };
const names = (toolsets: Toolset[], readOnly = false) => buildTools(manifest, engine, { toolsets, readOnly }).tools.map((t) => t.name);
const all = buildTools(manifest, engine);
const tool = (name: string): Tool => all.byName.get(name)!;
const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
const AGENT_KEY = `cmk_${"a".repeat(43)}`;
const ORG = "00000000-0000-4000-8000-000000000001";

describe("toolsets", () => {
  test("by default every tool is listed; core is under 45 tools that all exist and cover catalog, stock, orders, customers, metrics and approvals", () => {
    assert.deepEqual(names(["all"]), all.tools.map((t) => t.name));
    const core = names(["core"]);
    assert.ok(core.length <= 45, `${core.length} core tools`);
    for (const name of CORE) assert.ok(all.byName.has(name), name);
    assert.deepEqual(core.toSorted(), [...CORE].sort());
    for (const want of ["commerce_products_list", "commerce_inventory_list", "commerce_orders_list", "commerce_customers_list", "commerce_metrics_get", "commerce_approval_status", "cm_product_update", "cm_order_update"]) assert.ok(core.includes(want), want);
  });

  test("each domain toolset is non-empty, fits OpenAI's 128-tool cap, and together they are every tool", () => {
    const actions = new Map(manifest.writes.map((w) => [w.tool, w.action]));
    const domains = TOOLSETS.filter((t) => t !== "core" && t !== "all");
    const seen = new Set<string>();
    for (const t of domains) {
      const listed = names([t]);
      assert.ok(listed.length > 1 && listed.length <= 128, `${t}: ${listed.length}`);
      for (const n of listed) seen.add(n);
    }
    assert.equal(seen.size, all.tools.length);
    assert.equal(toolsetOf("cm_return_approve", actions), "orders");
    assert.equal(toolsetOf("cm_return_policy_set", actions), "settings");
    assert.equal(toolsetOf("commerce_reports_overview", actions), "analytics");
    assert.equal(toolsetOf("commerce_gift_cards_list", actions), "discounts");
    assert.equal(toolsetOf("commerce_loyalty_balance", actions), "customers");
  });

  test("toolsets combine, and --read-only keeps only read-only tools plus the approval poll", () => {
    const both = names(["catalog", "orders"]);
    assert.ok(both.includes("cm_product_update") && both.includes("cm_order_cancel") && both.includes("commerce_approval_status"));
    assert.ok(!both.includes("cm_customer_create"));
    const readOnly = buildTools(manifest, engine, { toolsets: ["core"], readOnly: true }).tools;
    assert.ok(readOnly.length > 10 && readOnly.every((t) => t.annotations.readOnlyHint));
    assert.ok(readOnly.some((t) => t.name === "commerce_approval_status"));
  });

  test("ARCHWAY_MCP_TOOLSETS and ARCHWAY_MCP_READ_ONLY are parsed, and an unknown toolset is refused", () => {
    const base = { ARCHWAY_API_URL: "http://127.0.0.1:4318", ARCHWAY_ORG_ID: ORG, ARCHWAY_AGENT_KEY: AGENT_KEY };
    assert.deepEqual([configFromEnv(base).toolsets, configFromEnv(base).readOnly], [undefined, false]);
    const c = configFromEnv({ ...base, ARCHWAY_MCP_TOOLSETS: " Core,orders,core ", ARCHWAY_MCP_READ_ONLY: "1" });
    assert.deepEqual([c.toolsets, c.readOnly], [["core", "orders"], true]);
    assert.throws(() => parseToolsets("core,everything"), (e: Error) => e instanceof ConfigError && /everything/.test(e.message));
    assert.throws(() => parseToolsets(" , "), ConfigError);
    assert.throws(() => configFromEnv({ ...base, ARCHWAY_MCP_READ_ONLY: "yes" }), ConfigError);
  });
});

describe("read tools take the query parameters the manifest documents", () => {
  const accepts = (name: string, args: Record<string, unknown>) => assert.deepEqual(problems(tool(name).inputSchema, args), [], `${name} ${JSON.stringify(args)}`);
  const refuses = (name: string, args: Record<string, unknown>) => assert.notDeepEqual(problems(tool(name).inputSchema, args), [], `${name} ${JSON.stringify(args)}`);

  test("every read with a query in the manifest exposes exactly those properties", () => {
    for (const r of manifest.reads.filter((x) => x.query && x.tool !== "manifest_actions")) {
      const t = tool(r.tool.startsWith("cm_") ? r.tool : `commerce_${r.tool}`);
      for (const k of Object.keys(r.query!.properties ?? {})) assert.ok(k in t.inputSchema.properties!, `${t.name}.${k}`);
      for (const k of r.query!.required ?? []) assert.ok(t.inputSchema.required!.includes(k), `${t.name} requires ${k}`);
    }
  });

  test("the documented filters, reports, pagination and module reads", () => {
    accepts("commerce_orders_list", { query: "#1001", status: "open", fulfillment_status: "unfulfilled", tag: "vip", email: "a@example.com", financial_status: "paid", limit: 5, cursor: "c" });
    refuses("commerce_orders_list", { status: "shipped" });
    accepts("commerce_packing_slips_print", { orders: "1001,1002" });
    refuses("commerce_packing_slips_print", {});
    for (const r of ["sales_over_time", "sales_by_product", "sales_by_discount", "sales_by_channel", "orders_over_time"]) accepts(`commerce_reports_${r}`, { from: "2026-01-01", to: "2026-01-31", interval: "week", format: "csv" });
    accepts("commerce_reports_overview", { from: "2026-01-01", to: "2026-01-31", compare: "previous_year", interval: "month" });
    accepts("commerce_reports_inventory_value", { format: "csv" });
    accepts("commerce_exchange_rates_list", { quoteCurrency: "EUR", first: 10 });
    accepts("commerce_tax_registrations_list", { status: "all" });
    accepts("commerce_function_runs_list", { functionId: ORG, limit: 10 });
    accepts("commerce_payments_check_list", { first: 10, after: ORG });
    accepts("commerce_products_list", { first: 10, after: ORG, status: "unlisted" });
    accepts("commerce_products_list", { limit: 10, cursor: ORG });
    accepts("commerce_metrics_get", { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" });
    accepts("commerce_loyalty_balance", { customerId: "gid://shopify/Customer/1" });
    refuses("commerce_loyalty_balance", {});
    refuses("commerce_products_list", { first: 101 });
    refuses("commerce_products_list", { bogus: 1 });
    assert.match(tool("commerce_products_list").description, /pass it as after/);
    assert.match(tool("commerce_orders_list").description, /pass it as cursor/);
  });

  test("a call sends what it was given as the query string", async () => {
    await tool("commerce_orders_list").run({ status: "open", limit: 5 });
    assert.deepEqual(calls.at(-1), { method: "GET", path: "/orders", query: { status: "open", limit: "5" } });
  });

  test("the manifest's enums are the engine's", () => {
    const props = manifest.reads.find((r) => r.tool === "orders_list")!.query!.properties!;
    assert.deepEqual(props.financial_status.enum, [...FINANCIAL_STATUSES]);
    assert.deepEqual(props.status.enum, [...ORDER_STATUSES]);
    assert.deepEqual(props.fulfillment_status.enum, [...FULFILLMENT_STATUSES]);
    assert.deepEqual(props.sort.enum, [...ORDER_SORTS]);
    assert.deepEqual(props.risk_level.enum, [...RISK_LEVELS]);
    assert.deepEqual(manifest.reads.find((r) => r.tool === "metrics_get")!.query!.properties!.trafficBasis.enum, [...TRAFFIC_BASES]);
  });
});

/** An engine that serves only the operator manifest, for the CLI's --check. */
async function manifestServer() {
  const server = httpServer((req, res) => {
    if (req.url === `/admin/v1/orgs/${ORG}/manifest/operator` && req.headers.authorization === `Bearer ${AGENT_KEY}`) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(manifest));
    res.writeHead(401).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise((r) => server.close(r)) };
}

describe("archway-commerce-mcp CLI", () => {
  const run = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, [cli, ...args], { env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8" });

  test("--help and --version print to stdout and exit 0", () => {
    for (const flag of ["--help", "-h"]) {
      const out = run([flag]);
      assert.equal(out.status, 0);
      assert.match(out.stdout, /Usage: archway-commerce-mcp/);
      assert.match(out.stdout, /--toolsets core/);
    }
    for (const flag of ["--version", "-v"]) assert.match(run([flag]).stdout, /^\d+\.\d+\.\d+\n$/);
  });

  test("an unknown option, a bad port and an unknown toolset exit 2 with one line", () => {
    const unknown = run(["--bogus"]);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /^archway-commerce-mcp: .*--bogus.*\(see --help\)\n$/);
    for (const port of ["0", "65536", "80a"]) {
      const out = run(["--http", "--port", port]);
      assert.equal(out.status, 2, port);
      assert.match(out.stderr, /--port must be a whole number from 1 to 65535/);
    }
    const env = { ARCHWAY_API_URL: "http://127.0.0.1:9", ARCHWAY_ORG_ID: ORG, ARCHWAY_AGENT_KEY: AGENT_KEY };
    assert.match(run(["--toolsets", "nope"], env).stderr, /Unknown toolset nope/);
  });

  test("--check reads the manifest, prints the tool count and the toolsets, and never the key", async () => {
    const engineServer = await manifestServer();
    try {
      const env = { ARCHWAY_API_URL: engineServer.url, ARCHWAY_ORG_ID: ORG, ARCHWAY_AGENT_KEY: AGENT_KEY };
      const out = await promisify(execFile)(process.execPath, [cli, "--check", "--toolsets", "core", "--read-only"], { env: { PATH: process.env.PATH ?? "", ...env } });
      const count = buildTools(manifest, engine, { toolsets: ["core"], readOnly: true }).tools.length;
      assert.equal(out.stdout, `archway-commerce-mcp: ok, ${count} tools (toolsets: core, read-only) from ${engineServer.url}\n`);
      assert.ok(!(out.stdout + out.stderr).includes(AGENT_KEY));
    } finally { await engineServer.close(); }
  });
});

describe("streamable HTTP from a browser (MCP Inspector)", () => {
  test("OPTIONS /mcp answers an allowed origin's preflight with CORS headers; another origin is 403", async () => {
    const { server, port } = await startHttp({ built: all, engine, manifest }, { host: "127.0.0.1", port: 0 });
    const send = (method: string, origin: string, body?: string) => fetch(`http://127.0.0.1:${port}/mcp`, {
      method, body, headers: { origin, "content-type": "application/json", accept: "application/json, text/event-stream", "access-control-request-method": "POST" },
    });
    try {
      const pre = await send("OPTIONS", "http://localhost:6274");
      assert.equal(pre.status, 204);
      assert.equal(pre.headers.get("access-control-allow-origin"), "http://localhost:6274");
      assert.match(pre.headers.get("access-control-allow-headers")!, /mcp-protocol-version/);
      assert.match(pre.headers.get("access-control-allow-methods")!, /POST/);
      const list = await send("POST", "http://localhost:6274", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
      assert.equal(list.status, 200);
      assert.equal(list.headers.get("access-control-allow-origin"), "http://localhost:6274");
      assert.equal(((await list.json()) as { result: { tools: unknown[] } }).result.tools.length, all.tools.length);
      const evil = await send("OPTIONS", "http://evil.example");
      assert.equal(evil.status, 403);
      assert.equal(evil.headers.get("access-control-allow-origin"), null);
    } finally { await new Promise((r) => server.close(r)); }
  });
});
