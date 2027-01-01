// The MCP server against a real engine: the tool list is the manifest, reads work, a governed write by an agent is pending until a person approves it,
// money always waits, and the engine's own errors reach the agent unchanged. Clients are the SDK's own, over streamable HTTP and over stdio.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { after, before, describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { govRequests } from "../../../src/db/schema.ts";
import { actionManifest, operatorManifest } from "../../../src/events/manifest.ts";
import { ACTIONS } from "../../../src/governance/actions.ts";
import type { ActionName } from "../../../src/governance/actions.ts";
import { canaryParams, numericCanaryParams } from "../../../src/governance/canary-params.ts";
import { configFromEnv, ConfigError } from "./config.ts";
import { startHttp } from "./http.ts";
import { ArgumentError, readRequest, writeRequest } from "./request.ts";
import { prepare } from "./server.ts";
import { engineWorld } from "./test-support.ts";
import type { EngineWorld } from "./test-support.ts";

const key = () => `mcp-test-${crypto.randomUUID()}`;

type Json = Record<string, any>;
const result = (r: any): Json => JSON.parse(r.content[0].text);

describe("operator MCP server", () => {
  let w: EngineWorld;
  let client: Client;
  let close: () => Promise<void>;
  before(async () => {
    w = await engineWorld();
    const running = await prepare(w.config());
    const { server, port } = await startHttp(running, { host: "127.0.0.1", port: 0 });
    client = new Client({ name: "contract-test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
    close = async () => { await client.close(); await new Promise((r) => server.close(r)); };
  });
  after(async () => { await close(); await w.close(); });

  test("Shopify profile preview is opt-in, takes no arguments, and keeps credentials out of transport results", async () => {
    const cfg = w.config();
    const name = "commerce_shopify_profile_preview";
    const env = {
      ARCHWAY_API_URL: cfg.apiUrl, ARCHWAY_ORG_ID: cfg.orgId, ARCHWAY_AGENT_KEY: cfg.agentKey,
      SHOPIFY_IMPORT_SHOP: "source.myshopify.com", SHOPIFY_CLIENT_ID: "fixture-id", SHOPIFY_CLIENT_SECRET: "fixture-secret",
    };
    assert.equal((await client.listTools()).tools.some((tool) => tool.name === name), false);
    assert.throws(() => configFromEnv({ ...env, SHOPIFY_IMPORT_SHOP: "example.org" }), ConfigError);
    assert.throws(() => configFromEnv({ ...env, SHOPIFY_ADMIN_ACCESS_TOKEN: "ambiguous" }), ConfigError);
    const calls: { url: string; init?: RequestInit }[] = [];
    const running = await prepare(configFromEnv(env), async (url, init) => {
      if (String(url).endsWith("/manifest/operator")) return fetch(url, init);
      calls.push({ url: String(url), init });
      if (calls.length === 2) return Response.json({ error: env.SHOPIFY_CLIENT_SECRET }, { status: 502 });
      if (calls.length === 3) throw new Error(env.SHOPIFY_CLIENT_SECRET);
      return Response.json({ plan: [{ method: "PATCH", path: "/shop", fields: ["name"] }], review: { webhooksRequiringReview: 1 } });
    });
    const { server, port } = await startHttp(running, { host: "127.0.0.1", port: 0 });
    const reviewer = new Client({ name: "profile-review", version: "0" });
    try {
      await reviewer.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`)));
      const tool = (await reviewer.listTools()).tools.find((t) => t.name === name)!;
      assert.equal(tool.annotations?.readOnlyHint, true);
      assert.deepEqual(tool.inputSchema.properties, {});
      const invalid = await reviewer.callTool({ name, arguments: { shopDomain: "other.myshopify.com", clientSecret: "supplied" } });
      assert.equal(invalid.isError, true);
      assert.equal(calls.length, 0);
      const response = await reviewer.callTool({ name, arguments: {} });
      assert.equal(result(response).result.review.webhooksRequiringReview, 1);
      const { url, init } = calls[0];
      assert.equal(url, `${cfg.apiUrl}/admin/v1/orgs/${cfg.orgId}/import-jobs/store-profile`);
      assert.equal(init?.method, "POST");
      assert.equal(init?.redirect, "error");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        shopDomain: "source.myshopify.com", clientId: "fixture-id", clientSecret: "fixture-secret", summaryOnly: true,
      });
      const refused = await reviewer.callTool({ name, arguments: {} });
      const unavailable = await reviewer.callTool({ name, arguments: {} });
      assert.equal(refused.isError, true);
      assert.equal(unavailable.isError, true);
      assert.doesNotMatch(JSON.stringify({ tool, invalid, response, refused, unavailable }), /fixture-secret|fixture-id|supplied/);
    } finally {
      await reviewer.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  test("the tool list is the manifest: one tool per governed action, the reads, and the approval poll", async () => {
    const { tools } = await client.listTools();
    const manifest = operatorManifest("/admin/v1/orgs/{orgId}");
    const names = tools.map((t) => t.name);
    assert.equal(new Set(names).size, names.length);
    for (const wr of manifest.writes) assert.ok(names.includes(wr.tool), wr.tool);
    const expectedReads = manifest.reads.filter((r) => r.tool !== "manifest_actions").map((r) => r.tool.startsWith("cm_") ? r.tool : `commerce_${r.tool}`);
    assert.deepEqual(names.toSorted(), [...manifest.writes.map((x) => x.tool), ...expectedReads, "commerce_approval_status"].sort());
    assert.ok(names.includes("commerce_approval_status"));
    assert.ok(actionManifest().actions.some((a) => a.name === "cm.approval.release_refund_reservation"));
    assert.ok(!names.includes("cm_approval_release_refund_reservation"), "the operator uses an agent key; this action requires an owner");
    // a tool's description and schema are the manifest's
    const price = tools.find((t) => t.name === "cm_price_set")!;
    const entry = actionManifest().actions.find((a) => a.name === "cm.price.set")!;
    assert.deepEqual(Object.keys(price.inputSchema.properties!).filter((k) => k !== "idempotencyKey").sort(), Object.keys(entry.params.properties!).sort());
    assert.match(price.description!, /Change a variant's price/);
    // annotations: reads are read-only, money and deletes are destructive, and nothing is open-world
    const by = Object.fromEntries(tools.map((t) => [t.name, t.annotations!]));
    for (const name of [...expectedReads, "commerce_approval_status"]) {
      assert.deepEqual([by[name].readOnlyHint, by[name].destructiveHint], [true, false], name);
    }
    for (const write of manifest.writes) assert.equal(by[write.tool].readOnlyHint, false, write.tool);
    assert.equal(by.cm_payment_refund.destructiveHint, true);
    assert.equal(by.cm_product_delete.destructiveHint, true);
    assert.equal(by.cm_product_update.destructiveHint, false);
    assert.ok(tools.every((t) => t.annotations!.openWorldHint === false));
  });

  test("the briefing can read a metrics window and identify a product at its low-stock threshold", async () => {
    const window = { from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z" };
    const metrics = result(await client.callTool({ name: "commerce_metrics_get", arguments: window }));
    assert.equal(metrics.outcome, "read");
    assert.deepEqual([metrics.result.from, metrics.result.to], [window.from, window.to]);

    const { A, locationId } = w.shop;
    const setup = await w.asPerson("owner", "PUT", `/variants/${A.id}/low-stock-threshold`, { locationId, lowStockThreshold: 3 });
    assert.equal(setup.status, 200);
    const low = result(await client.callTool({ name: "commerce_low_stock_list", arguments: {} }));
    assert.equal(low.outcome, "read");
    assert.equal(low.result.rows.length, 1);
    const [row] = low.result.rows;
    assert.deepEqual([row.variant_id, row.location_id, row.available, row.threshold], [A.id, locationId, 3, 3]);
    const product = result(await client.callTool({ name: "commerce_products_get", arguments: { productId: row.product_id } }));
    assert.equal(product.result.title, "Tee");
  });

  test("every write and read tool asks a route the engine registers (method and path), for each way a route depends on the arguments", async () => {
    const routes = (w.app as unknown as { routes: { method: string; path: string }[] }).routes;
    const has = (method: string, path: string) => routes.filter((r) => r.path.startsWith("/admin/v1/")).some((r) => r.method === method && new RegExp(`^${r.path.replace(/:[A-Za-z]+/g, "[^/]+")}$`).test(path.split("?")[0]));
    const id = "00000000-0000-4000-8000-0000000000aa";
    const manifest = operatorManifest("/admin/v1/orgs/{orgId}");
    const extra: Record<string, Record<string, unknown>[]> = {
      "cm.content.publish": [{ kind: "section" }], "cm.content.unpublish": [{ kind: "section" }],
      "cm.collection.update": [{ productId: id, add: true }, { productId: id, add: false }], "cm.shipping_rate.create": [{ zoneId: null }],
      "cm.filter.configure": [{ defaults: true }], "cm.shipping_label.buy": [{ direction: "return" }],
    };
    for (const wr of manifest.writes) {
      for (const more of [{}, ...(extra[wr.action] ?? [])]) {
        const sample: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(wr.inputSchema.properties ?? {})) sample[k] = (v as { type?: unknown }).type === "string" || Array.isArray((v as { type?: unknown }).type) ? ((v as { format?: string }).format === "uuid" ? id : "x") : (v as { type?: unknown }).type === "integer" ? 1 : (v as { type?: unknown }).type === "boolean" ? true : {};
        const call = writeRequest(wr, { ...sample, ...more });
        assert.ok(has(call.method, `/admin/v1/orgs/${w.shop.orgId}${call.path}`), `${wr.action} ${JSON.stringify(more)} -> ${call.method} ${call.path}`);
      }
    }
    for (const r of manifest.reads) if (r.tool !== "manifest_actions") {
      // every `{name}` in a read's path gets a sample id, so a read added with a new path parameter (markets_get has {marketId}) needs no edit here
      const path = r.path.replace("/admin/v1/orgs/{orgId}", "");
      const call = readRequest(path, Object.fromEntries([...path.matchAll(/\{([A-Za-z]+)\}/g)].map((m) => [m[1], m[1] === "idOrNumber" ? "1001" : id])));
      assert.ok(has("GET", `/admin/v1/orgs/${w.shop.orgId}${call.path}`), `${r.tool} -> ${call.path}`);
    }
  });

  test("no tool can create or reveal keys", async () => {
    const { tools } = await client.listTools();
    for (const t of tools) assert.doesNotMatch(`${t.name} ${t.description}`, /\bagent key|api key|gov_keys|createKey/i, t.name);
    assert.ok(!tools.some((t) => /key/.test(t.name)));
  });

  test("a level-1 read works and carries no write", async () => {
    await w.product();
    const r = result(await client.callTool({ name: "commerce_products_list", arguments: { limit: 1 } }));
    assert.equal(r.outcome, "read");
    assert.equal(r.result.products.length, 1);
    const orders = result(await client.callTool({ name: "commerce_orders_list", arguments: {} }));
    assert.equal(orders.outcome, "read");
  });

  const refundNote = "Ada Lovelace asked for this refund by phone";
  // A list shows at most 200 rows, and one planted request per action is more than that on this branch, so the planted rows are split over three
  // statuses and each status is listed on its own (the refund asked below is the one pending).
  const PLANTED_STATUSES = ["executed", "rejected", "expired"] as const;
  const approvalsSeen = async () => (await Promise.all((["pending", ...PLANTED_STATUSES] as const).map(async (status) => {
    return JSON.stringify(result(await client.callTool({ name: "commerce_approvals_list", arguments: { status } })));
  }))).join("\n");
  const personSeen = async () => (await Promise.all(PLANTED_STATUSES.map(async (status) => {
    const page = await w.asPerson("owner", "GET", `/approvals?status=${status}`);
    assert.ok(page.json.approvals.length < 200, "a list holds every planted row of its status");
    return JSON.stringify(page.json);
  }))).join("\n");

  test("an approval an agent lists over MCP carries no refund reason a person typed, until an owner grants the scope; a person reads it at once", async () => {
    await w.setRules({ "cm.payment.refund": { level: 3 } });
    const order = await w.paidOrder();
    const asked = result(await client.callTool({ name: "cm_payment_refund", arguments: { idempotencyKey: key(), idOrNumber: String(order.number), amountMinor: 100, reason: refundNote } }));
    assert.equal(asked.outcome, "pending_approval", JSON.stringify(asked));
    const listed = await approvalsSeen();
    assert.ok(listed.includes(asked.approval.id), "the agent sees the request");
    assert.equal(listed.includes("by phone"), false, `the agent's approval list leaks the reason: ${listed.slice(0, 400)}`);
    const one = result(await client.callTool({ name: "commerce_approval_status", arguments: { id: asked.approval.id } }));
    assert.equal(JSON.stringify(one).includes("by phone"), false);
    const person = (await w.asPerson("owner", "GET", `/approvals/${asked.approval.id}`)).json.approval;
    assert.equal(person.params.reason, refundNote, "the owner reads it");
  });

  test("the approval status over MCP carries the fields a person reads, for an agent without the scope: expiresAt and decidedAt keep their keys", async () => {
    await w.setRules({ "cm.payment.refund": { level: 3 } });
    const order = await w.paidOrder();
    const asked = result(await client.callTool({ name: "cm_payment_refund", arguments: { idempotencyKey: key(), idOrNumber: String(order.number), amountMinor: 100, reason: "r" } }));
    const status = result(await client.callTool({ name: "commerce_approval_status", arguments: { id: asked.approval.id } }));
    assert.deepEqual(Object.keys(status.approval).sort(), ["approver", "decidedAt", "decisionNote", "expiresAt", "level", "reason"]);
    assert.equal(typeof status.approval.expiresAt, "string", JSON.stringify(status.approval));
    const listed = result(await client.callTool({ name: "commerce_approvals_list", arguments: { status: "all" } }));
    const row = JSON.stringify(listed).match(new RegExp(`"id":"${asked.approval.id}"[^}]*`));
    assert.ok(row, "listed");
    assert.ok(JSON.stringify(listed).includes('"createdAt"') && JSON.stringify(listed).includes('"expiresAt"'), "the list keeps createdAt and expiresAt");
  });

  test("a non-PII agent polling commerce_approval_status on an approved refund sees applied via preserved outcome.summary without leaking PII", async () => {
    await w.setRules({ "cm.payment.refund": { level: 3 } });
    const order = await w.paidOrder();
    assert.ok(order.email);
    const buyerEmail = order.email;
    const privateReason = "Buyer Grace Hopper called about shipping box";
    const asked = result(await client.callTool({ name: "cm_payment_refund", arguments: { idempotencyKey: key(), idOrNumber: String(order.number), amountMinor: 100, reason: privateReason } }));
    assert.equal(asked.outcome, "pending_approval", JSON.stringify(asked));
    const approved = await w.asPerson("owner", "POST", `/approvals/${asked.approval.id}/approve`, { note: "Verified with Grace" });
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    const polled = result(await client.callTool({ name: "commerce_approval_status", arguments: { id: asked.approval.id } }));
    assert.deepEqual([polled.outcome, polled.status], ["applied", "executed"], JSON.stringify(polled));
    assert.deepEqual(polled.result, {
      ok: true,
      summary: {
        httpStatus: 201,
        resourceKind: "refund",
        hasResourceId: true,
        status: "succeeded",
        refundLegCount: 1,
        pendingLegCount: 0,
        failedLegCount: 0,
      },
    });
    const serialized = JSON.stringify(polled);
    for (const secret of [privateReason, "Grace Hopper", "Verified with Grace", buyerEmail]) {
      assert.equal(serialized.includes(secret), false, `approval status leaked ${secret}`);
    }
  });

  const canariesPlanted: string[] = [];
  test("every governed action's stored params, listed over MCP: a canary in each text field is hidden from the agent without the scope and shown to a person", async () => {
    for (const [i, action] of (Object.keys(ACTIONS) as ActionName[]).entries()) {
      const { params, canaries } = canaryParams(action);
      const id = crypto.randomUUID();
      await w.t.db.insert(govRequests).values({
        orgId: w.shop.orgId, id, action, params, paramsSha256: id, movesMoney: false, level: 1, requester: { id: "k", kind: "agent", display: "Bot" }, requesterId: "k",
        idempotencyKey: `mcp-canary-${id}`, status: PLANTED_STATUSES[i % PLANTED_STATUSES.length], executor: "commerce", approval: "person", approverId: "p", decisionNote: "CANARY<note>", reason: "CANARY<reason>",
        outcome: { ok: true }, expiresAt: new Date(Date.now() + 3_600_000),
      });
      if (action === "cm.shipping.managed_wallet_add") {
        // Stripe customer and payment-method references are withheld from everyone (src/governance/http.ts visibleParams).
        canariesPlanted.push(...canaries.filter((c) => !c.includes("|params.stripeCustomerId|") && !c.includes("|params.paymentMethodReference|")));
      } else if (action !== "cm.shop.secret_set") {
        canariesPlanted.push(...canaries); // a secret's reference is withheld from everyone
      }
    }
    const text = await approvalsSeen();
    assert.ok(text.includes("cm.return.decline"), "the agent lists the requests");
    assert.deepEqual([...canariesPlanted, "CANARY<note>", "CANARY<reason>"].filter((c) => text.includes(c)).slice(0, 10), [], "no canary reaches the agent");
    const person = await personSeen();
    assert.deepEqual(canariesPlanted.filter((c) => !person.includes(c)).slice(0, 10), [], "the owner reads them all");
  });

  test("a request that failed (an owner created a customer with a duplicate email) shows the agent over MCP a code and no driver message, no email, no name", async () => {
    const body = { email: "dup.mcp@example.com", firstName: "Quentin", lastName: "Zzyzx", note: "Quentin never on Fridays" };
    assert.equal((await w.asPerson("owner", "POST", "/customers", body)).status, 201);
    assert.ok((await w.asPerson("owner", "POST", "/customers", body)).status >= 400);
    const listed = JSON.stringify(result(await client.callTool({ name: "commerce_approvals_list", arguments: { status: "failed" } })));
    assert.ok(listed.includes('"failed"'), `the agent lists the failed request: ${listed.slice(0, 300)}`);
    for (const text of ["dup.mcp@example.com", "Quentin", "Zzyzx", "Failed query", "params:"]) assert.equal(listed.includes(text), false, `the failed request shows "${text}"`);
    assert.ok(listed.includes('"code"'), "the code is shown");
  });

  test("a number under a personal key in a request's params (zip, phone, coordinate) is hidden from the agent over MCP", async () => {
    const numbers: string[] = [];
    for (const action of Object.keys(ACTIONS) as ActionName[]) {
      const { params, numbers: made } = numericCanaryParams(action);
      if (!made.length) continue;
      const id = crypto.randomUUID();
      await w.t.db.insert(govRequests).values({
        orgId: w.shop.orgId, id, action, params, paramsSha256: id, movesMoney: false, level: 1, requester: { id: "k", kind: "agent", display: "Bot" }, requesterId: "k",
        idempotencyKey: `mcp-numeric-${id}`, status: "executed", executor: "commerce", approval: "person", approverId: "p", reason: "r", outcome: { ok: true }, expiresAt: new Date(Date.now() + 3_600_000),
      });
      numbers.push(...made);
    }
    const text = JSON.stringify(result(await client.callTool({ name: "commerce_approvals_list", arguments: { status: "all" } })));
    const shown = (n: string) => new RegExp(`[:\\[,]${n.replace(".", "\\.")}(?=[,\\]}])`).test(text);
    assert.ok(numbers.length > 500);
    assert.deepEqual(numbers.filter(shown).slice(0, 10), [], "numbers under personal keys reach the agent");
    await w.t.pool.query("delete from base.cm__gov_requests where org_id = $1 and idempotency_key like 'mcp-numeric-%'", [w.shop.orgId]); // the list is paged: keep room for the later tests' requests
  });

  test("customer personal data: an agent over MCP reads orders with email empty until an owner grants its key the scope", async () => {
    const order = await w.paidOrder();
    const email = order.email as string;
    assert.ok(email);
    const read = async () => JSON.stringify(result(await client.callTool({ name: "commerce_orders_list", arguments: {} })).result);
    assert.equal((await read()).includes(email), false, "the agent's list has no buyer email");
    const detail = result(await client.callTool({ name: "commerce_orders_get", arguments: { idOrNumber: String(order.number) } }));
    assert.equal(JSON.stringify(detail).includes(email), false);
    assert.ok(JSON.stringify((await w.asPerson("staff", "GET", `/orders/${order.number}`)).json).includes(email), "staff keep their access");
    assert.ok(!(await client.listTools()).tools.some((t) => t.name === "cm_key_scope_grant"), "the grant is not a tool: the agent's own key can never be the one that asks");
    assert.equal((await w.asPerson("owner", "POST", `/keys/${w.agent.id}/scopes`, { scope: "customer_pii" })).status, 200);
    assert.equal((await read()).includes(email), true, "after the owner's grant the same call shows it");
    assert.equal((await approvalsSeen()).includes(refundNote), true, "and the refund reason in the approval list");
    const seen = await approvalsSeen();
    assert.deepEqual(canariesPlanted.filter((c) => !seen.includes(c)).slice(0, 10), [], "and every canary");
  });

  test("a page of products continues with the cursor", async () => {
    await w.product(); await w.product();
    const first = result(await client.callTool({ name: "commerce_products_list", arguments: { limit: 2 } })).result;
    assert.equal(first.products.length, 2);
    assert.equal(first.pageInfo.hasNextPage, true);
    const second = result(await client.callTool({ name: "commerce_products_list", arguments: { limit: 2, cursor: first.pageInfo.nextCursor } })).result;
    assert.ok(second.products.length >= 1);
    assert.ok(!second.products.some((p: Json) => first.products.some((q: Json) => q.id === p.id)));
  });

  test("a level-2 write runs and answers with its receipt", async () => {
    const p = await w.product();
    const r = result(await client.callTool({ name: "cm_product_update", arguments: { idempotencyKey: key(), id: p.productId, expectedVersion: p.productVersion, body: { title: "Big Mug" } } }));
    assert.equal(r.outcome, "applied");
    assert.match(r.receipt.requestId, /^[0-9a-f-]{36}$/);
    const read = result(await client.callTool({ name: "commerce_products_get", arguments: { productId: p.productId } }));
    assert.equal(read.result.title, "Big Mug");
  });

  test("a price change by an agent lands pending; a person's approval applies it; the poll then says applied", async () => {
    const p = await w.product();
    const pend = result(await client.callTool({ name: "cm_price_set", arguments: { idempotencyKey: key(), id: p.variantId, expectedVersion: p.variantVersion, body: { priceMinor: 2000 } } }));
    assert.equal(pend.outcome, "pending_approval");
    assert.equal(pend.approval.level, 1);
    assert.match(pend.approval.who_can_approve, /owner or staff/);
    assert.ok(pend.approval.link.includes(`/approvals/${pend.approval.id}`));
    assert.equal((await w.asToken("GET", `/products/${p.productId}`)).json.variants[0].priceMinor, "1000", "nothing happened yet");
    const waiting = result(await client.callTool({ name: "commerce_approval_status", arguments: { id: pend.approval.id } }));
    assert.deepEqual([waiting.outcome, waiting.status], ["pending_approval", "pending"]);
    const approved = await w.asPerson("staff", "POST", `/approvals/${pend.approval.id}/approve`, { note: "ok" });
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    const done = result(await client.callTool({ name: "commerce_approval_status", arguments: { id: pend.approval.id } }));
    assert.deepEqual([done.outcome, done.status, done.receipt.requestId], ["applied", "executed", pend.approval.id]);
    assert.equal((await w.asToken("GET", `/products/${p.productId}`)).json.variants[0].priceMinor, "2000");
  });

  test("a refund is pending for an agent even when policy would let it run, and money does not move", async () => {
    await w.setRules({ "cm.payment.refund": { level: 3 } });
    const order = await w.paidOrder();
    const refundCallsBefore = w.stripe.refundCalls.length;
    const r = result(await client.callTool({ name: "cm_payment_refund", arguments: { idempotencyKey: key(), idOrNumber: String(order.number), amountMinor: 100, reason: "late" } }));
    assert.equal(r.outcome, "pending_approval", JSON.stringify(r));
    assert.equal(w.stripe.refundCalls.length, refundCallsBefore);
    const [row] = (await w.asPerson("owner", "GET", "/approvals?status=pending")).json.approvals.filter((a: Json) => a.id === r.approval.id);
    assert.deepEqual([row.action, row.movesMoney, row.status], ["cm.payment.refund", true, "pending"]);
  });

  test("no MCP tool writes a notification's email body (the template writes are a person's, through the admin API, which refuses a body)", async () => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const name of ["cm_notification_update", "cm_notification_revert", "cm_notification_test_send"]) assert.ok(!names.includes(name), name);
    for (const t of (await client.listTools()).tools) assert.ok(!/notification/.test(t.name) || !t.name.startsWith("cm_"), t.name);
  });

  test("the engine's refusals reach the agent unchanged", async () => {
    const missing = await client.callTool({ name: "cm_product_update", arguments: { idempotencyKey: key(), id: "00000000-0000-4000-8000-0000000000aa", expectedVersion: 1, body: { title: "x" } } });
    assert.equal(missing.isError, true);
    const body = result(missing);
    assert.equal(body.outcome, "refused");
    assert.equal(body.status, 404);
    assert.equal(body.error.error, "Product not found");
    const p = await w.product();
    const stale = result(await client.callTool({ name: "cm_product_update", arguments: { idempotencyKey: key(), id: p.productId, expectedVersion: 999, body: { title: "x" } } }));
    assert.equal(stale.status, 409);
    const bad = result(await client.callTool({ name: "cm_webhook_subscribe", arguments: { idempotencyKey: key(), body: { topic: "NOT_A_TOPIC", webhookSubscription: { callbackUrl: "https://example.com/h" } } } }));
    assert.equal(bad.outcome, "refused");
    assert.ok(Array.isArray(bad.error.userErrors), "userErrors as the engine sent them");
    assert.ok(bad.error.userErrors[0].field && bad.error.userErrors[0].message);
  });

  test("input is checked against the schema before anything is sent", async () => {
    const before = (await w.asPerson("owner", "GET", "/approvals?status=all")).json.approvals.length;
    const r = result(await client.callTool({ name: "cm_product_update", arguments: { idempotencyKey: key(), id: "not-a-uuid", expectedVersion: "one", body: {} } }));
    assert.equal(r.outcome, "invalid_input");
    assert.equal(r.sent, false);
    assert.ok(r.problems.length >= 2);
    const extra = result(await client.callTool({ name: "cm_product_update", arguments: { idempotencyKey: key(), id: "00000000-0000-4000-8000-0000000000aa", expectedVersion: 1, body: {}, sudo: true } }));
    assert.equal(extra.outcome, "invalid_input");
    assert.equal((await w.asPerson("owner", "GET", "/approvals?status=all")).json.approvals.length, before);
  });

  test("the shop details and filter tools take the version the caller read, and a stale one is refused by the engine", async () => {
    const digest = "0".repeat(64);
    // The tool's schema lists the field, so the call is not refused as invalid input, and the field reaches the route's body.
    const details = operatorManifest("/admin/v1/orgs/{orgId}").writes.find((x) => x.action === "cm.shop.details_update")!;
    assert.deepEqual(writeRequest(details, { body: { staffNotificationAddresses: [] }, expectedVersion: 3 }).body, { staffNotificationAddresses: [], expectedVersion: 3 });
    assert.deepEqual(writeRequest(details, { body: { staffNotificationAddresses: [] }, expectedDigest: digest }).body, { staffNotificationAddresses: [], expectedDigest: digest });
    const filters = operatorManifest("/admin/v1/orgs/{orgId}").writes.find((x) => x.action === "cm.filter.configure")!;
    assert.deepEqual(writeRequest(filters, { body: { filters: [] }, expectedDigest: digest }), { method: "PUT", path: "/filters/settings", body: { filters: [], expectedDigest: digest } });
    assert.deepEqual(writeRequest(filters, { defaults: true, expectedDigest: digest }), { method: "POST", path: "/filters/defaults", body: { expectedDigest: digest } });

    // Level 2: the agent's filter write runs, and the engine refuses it over a list that is not the one it read.
    const stale = result(await client.callTool({ name: "cm_filter_configure", arguments: { idempotencyKey: key(), body: { filters: [{ key: "vendor" }] }, expectedDigest: digest } }));
    assert.equal(stale.outcome, "refused", JSON.stringify(stale));
    assert.equal(stale.status, 409);
    assert.match(JSON.stringify(stale.error), /Version conflict/);
    // Level 1: the agent's details write waits for a person, and the version it read is part of what the person is shown.
    const held = result(await client.callTool({ name: "cm_shop_details_update", arguments: { idempotencyKey: key(), body: { staffNotificationAddresses: ["mcp@x.example"] }, expectedVersion: 1, expectedDigest: digest } }));
    assert.equal(held.outcome, "pending_approval", JSON.stringify(held));
    const [row] = (await w.asPerson("owner", "GET", "/approvals?status=pending")).json.approvals.filter((a: Json) => a.id === held.approval.id);
    assert.equal(row.params.expectedVersion, 1);
    assert.equal(row.params.expectedDigest, digest);
  });

  test("a path argument cannot move a call to another route", () => {
    const update = { action: "cm.product.update", http: { method: "PUT", path: "/admin/v1/orgs/{orgId}/products/{id}" } };
    for (const id of [".", ".."]) assert.throws(() => writeRequest(update, { id, body: {} }), ArgumentError, id);
    assert.throws(() => readRequest("/orders/{idOrNumber}", { idOrNumber: ".." }), ArgumentError);
    assert.equal(writeRequest(update, { id: "a/../b", body: {} }).path, "/products/a%2F..%2Fb", "a slash is encoded, so it stays one segment");
  });

  test("the agent key is only sent over https, or plain http on this machine", () => {
    const env = (url: string) => ({ ARCHWAY_API_URL: url, ARCHWAY_ORG_ID: "00000000-0000-4000-8000-000000000001", ARCHWAY_AGENT_KEY: `cmk_${"a".repeat(43)}` });
    for (const ok of ["https://commerce.example.com", "http://127.0.0.1:3000", "http://localhost:3000", "http://[::1]:3000"]) assert.equal(configFromEnv(env(ok)).apiUrl, ok);
    for (const bad of ["http://commerce.example.com", "http://10.0.0.5:3000", "ftp://commerce.example.com"]) assert.throws(() => configFromEnv(env(bad)), ConfigError, bad);
  });

  test("a retry with the same idempotencyKey is one request", async () => {
    const p = await w.product();
    const args = { id: p.productId, expectedVersion: p.productVersion, body: { title: "Once" }, idempotencyKey: `retry-${p.productId}` };
    const a = result(await client.callTool({ name: "cm_product_update", arguments: args }));
    const b = result(await client.callTool({ name: "cm_product_update", arguments: args }));
    assert.deepEqual([a.outcome, b.outcome, a.receipt.requestId === b.receipt.requestId], ["applied", "applied", true]);
  });

  test("the HTTP transport checks Host and Origin itself: only loopback names and the configured host get in, anything else is 403", async () => {
    const { request } = await import("node:http");
    const running = await prepare(w.config());
    const { server, port } = await startHttp(running, { host: "127.0.0.1", port: 0, allowedHosts: ["mcp.example.test"] });
    const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const send = (path: string, headers: Record<string, string | undefined>, method = "POST") => new Promise<number>((resolve, reject) => {
      const h = Object.fromEntries(Object.entries({ "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }).filter(([, v]) => v !== undefined)) as Record<string, string>;
      const req = request({ host: "127.0.0.1", port, path, method, headers: h }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode!)); });
      req.on("error", reject);
      req.end(method === "POST" ? ping : undefined);
    });
    try {
      for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, "localhost", "mcp.example.test", "MCP.example.test:4715"]) assert.equal(await send("/mcp", { host }), 200, host);
      for (const host of [`evil.example:${port}`, "evil.example", `127.0.0.1.evil.example:${port}`, `localhost.evil.example`, "[::2]", "mcp.example.test.evil.example"]) assert.equal(await send("/mcp", { host }), 403, `Host ${host}`);
      assert.equal(await send("/mcp", { host: `127.0.0.1:${port}`, origin: "http://evil.example" }), 403, "a page on another site (DNS rebinding or a cross-site fetch)");
      assert.equal(await send("/mcp", { host: `127.0.0.1:${port}`, origin: "null" }), 403);
      assert.equal(await send("/mcp", { host: `127.0.0.1:${port}`, origin: `http://localhost:${port}` }), 200);
      assert.equal(await send("/mcp", { host: `127.0.0.1:${port}`, origin: "https://mcp.example.test" }), 200);
      assert.equal(await send("/health", { host: "evil.example" }, "GET"), 403, "every path, not only /mcp");
      assert.equal(await send("/health", { host: `127.0.0.1:${port}` }, "GET"), 200);
      assert.equal(await send("/mcp", { host: "evil.example" }, "GET"), 403, "refused before the method is looked at");
    } finally { await new Promise((r) => server.close(r)); }
  });

  test("checkout customization through the operator tools reads current versions and proposes changes for approval", async () => {
    for (const kind of ["theme", "blocks"]) {
      const read = () => client.callTool({ name: `cm_checkout_${kind}_get`, arguments: {} }).then(result);
      const before = await read();
      assert.equal(before.outcome, "read");
      const expectedVersion = before.result.version;
      const body = kind === "theme" ? { colorScheme: "dark", inputTransparent: true, expectedVersion }
        : { blocks: [{ id: "note", type: "callout_banner", title: "Shipping", body: "Two days", tone: "info", slot: "before_pay_button", order: 1, enabled: true }], expectedVersion };
      const receipt = result(await client.callTool({ name: `cm_checkout_${kind}_set`, arguments: { idempotencyKey: key(), body } }));
      assert.equal(receipt.outcome, "pending_approval");
      assert.deepEqual((await read()).result, before.result);
    }
  });

  test("resources: the event catalogue, its topics and the shop's policies", async () => {
    const { resources } = await client.listResources();
    const uris = resources.map((r) => r.uri);
    for (const u of ["archway://events/catalogue", "archway://events/products.update", "archway://shop/policies", "archway://governance/actions"]) assert.ok(uris.includes(u), u);
    const cat = JSON.parse(((await client.readResource({ uri: "archway://events/catalogue" })).contents[0] as { text: string }).text);
    assert.ok(cat.topics.find((t: Json) => t.topic === "products/update").payload.type === "object");
    const topic = JSON.parse(((await client.readResource({ uri: "archway://events/orders.paid" })).contents[0] as { text: string }).text);
    assert.equal(topic.topic, "orders/paid");
    const pol = JSON.parse(((await client.readResource({ uri: "archway://shop/policies" })).contents[0] as { text: string }).text);
    assert.ok(Array.isArray(pol.policies));
    await assert.rejects(client.readResource({ uri: "archway://events/nope.nope" }));
  });

  test("a wrong key stops the server at start-up with a message that does not print the key", async () => {
    const wrong = "cmk_" + "A".repeat(43);
    await assert.rejects(prepare(w.config(wrong)), (e: Error) => /refused the agent key/.test(e.message) && !e.message.includes(wrong));
  });
});

describe("stdio smoke test (what MCP Inspector and Claude Code do)", () => {
  let w: EngineWorld;
  before(async () => { w = await engineWorld(); });
  after(async () => { await w.close(); });

  test("initialize, list tools, call one, list resources", async () => {
    const cfg = w.config();
    const transport = new StdioClientTransport({
      command: process.execPath, args: [fileURLToPath(new URL("./cli.ts", import.meta.url))], stderr: "pipe",
      env: { PATH: process.env.PATH ?? "", ARCHWAY_API_URL: cfg.apiUrl, ARCHWAY_ORG_ID: cfg.orgId, ARCHWAY_AGENT_KEY: cfg.agentKey },
    });
    const client = new Client({ name: "stdio-smoke", version: "0" });
    let stderr = "";
    transport.stderr?.on("data", (d) => { stderr += d; });
    await client.connect(transport);
    try {
      assert.equal(client.getServerVersion()?.name, "archway-commerce");
      const { tools } = await client.listTools();
      assert.ok(tools.length > 60);
      const r = result(await client.callTool({ name: "commerce_policies_list", arguments: {} }));
      assert.equal(r.outcome, "read");
      assert.ok((await client.listResources()).resources.length > 5);
    } finally { await client.close(); }
    assert.ok(!stderr.includes(cfg.agentKey), "the key is never written to stderr");
  });

  test("without a key it exits with a clear message, not a stack trace", async () => {
    const { spawnSync } = await import("node:child_process");
    const out = spawnSync(process.execPath, [fileURLToPath(new URL("./cli.ts", import.meta.url))], { env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
    assert.equal(out.status, 2);
    assert.match(out.stderr, /Set ARCHWAY_API_URL, ARCHWAY_ORG_ID, ARCHWAY_AGENT_KEY/);
    assert.equal(out.stdout, "");
  });
});
