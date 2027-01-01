import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { operatorManifest } from "../../../src/events/manifest.ts";
import type { Config } from "./config.ts";
import { engineClient } from "./engine.ts";
import { buildTools } from "./tools.ts";
import type { Tool } from "./tools.ts";

const ORG = "00000000-0000-4000-8000-000000000001";
const full = operatorManifest("/admin/v1/orgs/{orgId}");
const manifest = { ...full, writes: full.writes.map(({ over: _over, ...w }) => w) };
const config: Config = { apiUrl: "http://engine.test", orgId: ORG, agentKey: `cmk_${"a".repeat(43)}`, timeoutMs: 50 };
const REFUND = { idOrNumber: "1042", amountMinor: 100, reason: "damaged" };
const CONSEQUENTIAL = [
  "cm_payment_refund", "cm_order_cancel", "cm_order_edit_commit", "cm_fulfillment_create", "cm_gift_card_issue", "cm_gift_card_update",
  "cm_customer_store_credit_credit", "cm_customer_store_credit_debit", "cm_discount_create", "cm_product_update", "cm_inventory_adjust", "cm_price_set",
];

type Seen = { method: string; path: string; key: string | null };

/** An engine that keeps the first answer per Idempotency-Key, as the governance ledger does, and can lose the answer to the first attempt. */
function fakeEngine(opts: { loseFirstAnswer?: boolean } = {}) {
  const seen: Seen[] = [];
  const applied = new Map<string, unknown>();
  let lost = false;
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = init?.headers as Record<string, string>;
    const key = headers["idempotency-key"] ?? null;
    seen.push({ method: init?.method ?? "GET", path: url.pathname, key });
    if ((init?.method ?? "GET") === "GET") return Response.json({ orders: [], pageInfo: { nextCursor: null } });
    const first = !applied.has(String(key));
    if (first) applied.set(String(key), { status: "pending_approval", requestId: `00000000-0000-4000-8000-${String(applied.size + 1).padStart(12, "0")}`, level: 2, reason: "moves money" });
    if (first && opts.loseFirstAnswer && !lost) {
      lost = true;
      await new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
    }
    const body = applied.get(String(key)) as { requestId: string };
    return Response.json(body, { status: 202, headers: { "x-governance-request": body.requestId } });
  }) as typeof fetch;
  const { byName, tools } = buildTools(manifest, engineClient(config, fetchImpl));
  return { seen, applied, byName, tools };
}

const answer = (r: Awaited<ReturnType<Tool["run"]>>) => JSON.parse(r.content[0].text);

describe("consequential writes require a caller-supplied idempotencyKey", () => {
  test("every write tool, including every money-moving one, requires idempotencyKey in its schema; no read does", () => {
    const { tools } = fakeEngine();
    const writes = new Set(manifest.writes.map((w) => w.tool));
    for (const name of [...CONSEQUENTIAL, ...manifest.writes.filter((w) => w.moves_money).map((w) => w.tool)]) assert.ok(writes.has(name), name);
    for (const tool of tools) {
      const required = (tool.inputSchema.required ?? []) as string[];
      if (writes.has(tool.name)) {
        assert.ok(required.includes("idempotencyKey"), tool.name);
        assert.match(String(tool.inputSchema.properties?.idempotencyKey?.description), /^Required\. .*same key on every retry/, tool.name);
        assert.equal(tool.annotations.idempotentHint, true, tool.name);
      } else {
        assert.ok(tool.annotations.readOnlyHint, tool.name);
        assert.ok(!("idempotencyKey" in (tool.inputSchema.properties ?? {})), tool.name);
      }
    }
  });

  test("an omitted, empty, blank or malformed key fails before any request is sent", async () => {
    const { seen, byName } = fakeEngine();
    for (const name of CONSEQUENTIAL) {
      for (const idempotencyKey of [undefined, null, "", "   ", "has space", "x".repeat(201), "module-event:abc", 42]) {
        const args = { ...(name === "cm_payment_refund" ? REFUND : {}), ...(idempotencyKey === undefined ? {} : { idempotencyKey }) };
        const r = await byName.get(name)!.run(args);
        assert.equal(r.isError, true, `${name} ${String(idempotencyKey)}`);
        const a = answer(r);
        assert.equal(a.outcome, "invalid_input");
        assert.equal(a.sent, false);
        assert.match(a.problems[0], /idempotencyKey/);
      }
      const omitted = answer(await byName.get(name)!.run(name === "cm_payment_refund" ? REFUND : {}));
      assert.match(omitted.problems[0], /stable key made once per intent and reuse it on retries/);
    }
    assert.deepEqual(seen, [], "nothing reached the engine");
  });

  test("a retry after a timeout sends the identical key and converges on one proposal", async () => {
    const { seen, applied, byName } = fakeEngine({ loseFirstAnswer: true });
    const refund = byName.get("cm_payment_refund")!;
    const args = { ...REFUND, idempotencyKey: "refund-order-1042-damaged" };
    const first = answer(await refund.run(args));
    assert.equal(first.outcome, "engine_unreachable");
    assert.equal(first.idempotencyKey, "refund-order-1042-damaged");
    assert.match(first.message, /retry with the same idempotencyKey/);
    assert.match(first.next, /Retry this call with the same idempotencyKey.*Do not make a new key/);
    assert.doesNotMatch(JSON.stringify(first), new RegExp(config.agentKey));
    const second = answer(await refund.run(args));
    const third = answer(await refund.run(args));
    assert.equal(second.outcome, "pending_approval");
    assert.deepEqual(third, second);
    assert.equal(applied.size, 1, "one proposal in the ledger");
    assert.deepEqual(seen.map((s) => s.key), ["refund-order-1042-damaged", "refund-order-1042-damaged", "refund-order-1042-damaged"]);
    assert.ok(seen.every((s) => s.method === "POST" && s.path === `/admin/v1/orgs/${ORG}/orders/1042/refunds`), JSON.stringify(seen));
  });

  test("the key is forwarded verbatim, never regenerated, and a new intent gets its own proposal", async () => {
    const { seen, applied, byName } = fakeEngine();
    const key = "Agent-Run:7/refund#1~x";
    await byName.get("cm_payment_refund")!.run({ ...REFUND, idempotencyKey: key });
    await byName.get("cm_payment_refund")!.run({ ...REFUND, idempotencyKey: key });
    await byName.get("cm_payment_refund")!.run({ ...REFUND, amountMinor: 200, idempotencyKey: `${key}-second` });
    assert.deepEqual(seen.map((s) => s.key), [key, key, `${key}-second`]);
    assert.equal(applied.size, 2);
  });

  test("read-only tools work without an idempotencyKey and send none", async () => {
    const { seen, byName } = fakeEngine();
    const r = await byName.get("commerce_orders_list")!.run({});
    assert.equal(r.isError, undefined);
    assert.equal(answer(r).outcome, "read");
    assert.deepEqual(seen.map((s) => [s.method, s.key]), [["GET", null]]);
  });
});
