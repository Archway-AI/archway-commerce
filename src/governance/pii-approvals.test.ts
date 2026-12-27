// An approval or a request echoes the params of the action it holds. Some of those are words a person typed about a customer (a refund's reason), and an agent key
// without customer_pii must not read them there either: the shared redaction knows which params of which action are personal. Real app, real Postgres.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { govRequests } from "../db/schema.ts";
import { ACTIONS } from "./actions.ts";
import type { ActionName } from "./actions.ts";
import { canaryParams, numericCanaryParams } from "./canary-params.ts";
import { createKey } from "./keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

type Json = any;
const ACTIONS_COUNT_FLOOR = 150;
const REQUESTED = "Ada Lovelace asked for this refund by phone";

describe("approvals echo only what an agent may read", () => {
  let w: OrderWorld;
  const planted: { id: string; action: ActionName; canaries: string[]; params: Record<string, unknown> }[] = [];
  let owner: string; let staff: string; let agent: string; let agentId: string; let approvalId: string;
  before(async () => {
    w = await orderWorld("piiappr");
    const o = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Olive" });
    const st = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam" });
    const ag = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: st.id });
    [owner, staff, agent, agentId] = [o.key, st.key, ag.key, ag.id];
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    // The agent asks for a refund; it waits for a person, and the request keeps the reason as its param.
    const asked = await as(agent, "POST", `/orders/${order.number}/refunds`, { amountMinor: 100, reason: REQUESTED }, { "x-archway-approval": "required" }); // as the MCP server asks for money
    assert.equal(asked.status, 202, asked.text);
    approvalId = asked.json.requestId;
  });
  after(async () => { await w.done(); });

  const as = async (key: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() as Json };
  };
  // One planted request per action is more than a list's 200 rows, so they are split across statuses and each status is listed on its own.
  const PLANTED_STATUSES = ["executed", "rejected", "failed", "expired"] as const;
  const listed = async (key: string) => {
    const pages = await Promise.all(PLANTED_STATUSES.map((status) => as(key, "GET", `/approvals?status=${status}`)));
    for (const page of pages) { assert.equal(page.status, 200); assert.ok(page.json.approvals.length < 200, "a list holds every planted row of its status"); }
    return pages.map((page) => page.text).join("\n");
  };
  const reasons = async (key: string) => {
    // The refund is the one pending request: the planted rows below are not, and a list shows at most 200 rows.
    const list = (await as(key, "GET", "/approvals?status=pending")).json.approvals.find((a: Json) => a.id === approvalId);
    const one = (await as(key, "GET", `/approvals/${approvalId}`)).json.approval;
    return [list.params.reason, one.params.reason];
  };

  test("an agent without the scope gets no refund reason on the list or on the one request, and the other params stay", async () => {
    for (const path of ["/approvals?status=all", `/approvals/${approvalId}`]) {
      const bot = await as(agent, "GET", path);
      assert.equal(bot.text.includes("by phone"), false, `${path} leaks the refund reason: ${bot.text.slice(0, 500)}`);
    }
    assert.deepEqual(await reasons(agent), [null, null]);
    assert.equal((await as(agent, "GET", `/approvals/${approvalId}`)).json.approval.params.amountMinor, 100);
  });

  test("the owner and staff read it", async () => {
    for (const key of [owner, staff]) assert.deepEqual(await reasons(key), [REQUESTED, REQUESTED]);
  });

  test("every governed action: a canary in every text field of its stored params is hidden from an agent without the scope, and shown to the owner, staff and an agent with it", async () => {
    // One stored request per action in the registry, as a person or agent would have left it (written straight to the ledger, so every field can carry text).
    const NOTE = "CANARY<decisionNote>";
    const REASON = "CANARY<reason>";
    for (const [i, action] of (Object.keys(ACTIONS) as ActionName[]).entries()) {
      const { params, canaries } = canaryParams(action);
      const id = crypto.randomUUID();
      await w.db.insert(govRequests).values({
        orgId: w.shop.orgId, id, action, params, paramsSha256: id, movesMoney: false, level: 1, requester: { id: "k", kind: "agent", display: "Bot" }, requesterId: "k",
        idempotencyKey: `canary-${id}`, status: PLANTED_STATUSES[i % PLANTED_STATUSES.length], executor: "commerce", approval: "person", approverId: "p", decisionNote: NOTE, reason: REASON,
        outcome: { ok: true }, expiresAt: new Date(Date.now() + 3_600_000),
      });
      planted.push({ id, action, canaries, params });
    }
    const everyCanary = planted.flatMap((p) => p.canaries);
    // A secret's reference and managed-wallet Stripe references are withheld from everyone (visibleParams), so they are not ones a person is expected to read.
    const isWithheld = (c: string) =>
      c.startsWith("CANARY<cm.shop.secret_set|params.ref|")
      || c.startsWith("CANARY<cm.shipping.managed_wallet_add|params.stripeCustomerId|")
      || c.startsWith("CANARY<cm.shipping.managed_wallet_add|params.paymentMethodReference|");
    const shown = everyCanary.filter((c) => !isWithheld(c));
    assert.ok(everyCanary.length > ACTIONS_COUNT_FLOOR, `${everyCanary.length} canaries`);
    const seenBy = async (key: string) => {
      const list = await listed(key);
      const one = await Promise.all(planted.map((p) => as(key, "GET", `/approvals/${p.id}`)));
      return { list, one: one.map((r) => r.text) };
    };
    const hidden = await seenBy(agent);
    const missing: string[] = [];
    for (const c of everyCanary) if (hidden.list.includes(c) || hidden.one.some((t) => t.includes(c))) missing.push(c);
    for (const c of [NOTE, REASON]) if (hidden.list.includes(c)) missing.push(c);
    assert.deepEqual(missing.slice(0, 10), [], `${missing.length} canaries reach an agent without customer_pii`);
    // Numbers, ids and enum values stay: the approval is still readable.
    const refundish = planted.find((p) => p.action === "cm.payment.refund")!;
    assert.equal(JSON.parse(hidden.one[planted.indexOf(refundish)]).approval.params.amountMinor, 1);
    for (const key of [owner, staff]) {
      const seen = await seenBy(key);
      const lost = shown.filter((c) => !seen.list.includes(c) || !seen.one.some((t) => t.includes(c)));
      assert.deepEqual(lost.slice(0, 10), [], "a person reads everything");
    }
  });

  test("a path an action lists as safe shows only when its value looks like a reference: a text order reference on a hold, a refund and a return is hidden", async () => {
    const TEXT = "jane.doe@example.com lives at 12 Elm Street";
    const rows: { id: string; action: ActionName; value: string }[] = [];
    for (const [action, extra] of [["cm.order.release_hold", { resolution: "released" }], ["cm.payment.refund", { amountMinor: 1 }], ["cm.return.request", {}]] as const) {
      for (const value of [TEXT, "#1001", "1001", "gid://shopify/Order/1001", crypto.randomUUID()]) {
        const id = crypto.randomUUID();
        await w.db.insert(govRequests).values({
          orgId: w.shop.orgId, id, action, params: { idOrNumber: value, ...extra }, paramsSha256: id, movesMoney: false, level: 1, requester: { id: "k", kind: "agent", display: "Bot" }, requesterId: "k",
          idempotencyKey: `shape-${id}`, status: "pending", executor: "commerce", reason: "r", expiresAt: new Date(Date.now() + 3_600_000),
        });
        rows.push({ id, action, value });
      }
    }
    for (const r of rows) {
      const seen = (await as(agent, "GET", `/approvals/${r.id}`)).json.approval.params.idOrNumber;
      assert.equal(seen, r.value === TEXT ? null : r.value, `${r.action} idOrNumber ${JSON.stringify(r.value)} shows as ${JSON.stringify(seen)}`);
      assert.equal((await as(owner, "GET", `/approvals/${r.id}`)).json.approval.params.idOrNumber, r.value, "the owner reads it");
    }
    await w.t.pool.query("delete from base.cm__gov_requests where org_id = $1 and idempotency_key like 'shape-%'", [w.shop.orgId]);
  });

  test("every governed action: a number under a personal key (a zip, a phone, a coordinate, an address field) is hidden from an agent without the scope, and shown to a person", async () => {
    const numbers: string[] = [];
    for (const action of Object.keys(ACTIONS) as ActionName[]) {
      const { params, numbers: made } = numericCanaryParams(action);
      if (!made.length) continue;
      const id = crypto.randomUUID();
      await w.db.insert(govRequests).values({
        orgId: w.shop.orgId, id, action, params, paramsSha256: id, movesMoney: false, level: 1, requester: { id: "k", kind: "agent", display: "Bot" }, requesterId: "k",
        idempotencyKey: `numeric-${id}`, status: "pending", executor: "commerce", reason: "r", expiresAt: new Date(Date.now() + 3_600_000),
      });
      numbers.push(...made);
    }
    assert.ok(numbers.length > 500, `${numbers.length} numeric canaries`);
    const shown = (text: string, n: string) => new RegExp(`[:\\[,]${n.replace(".", "\\.")}(?=[,\\]}])`).test(text);
    const hidden = (await as(agent, "GET", "/approvals?status=pending")).text;
    assert.deepEqual(numbers.filter((n) => shown(hidden, n)).slice(0, 10), [], "numbers under personal keys reach an agent without customer_pii");
    const person = (await as(owner, "GET", "/approvals?status=pending")).text;
    assert.deepEqual(numbers.filter((n) => !shown(person, n)).slice(0, 10), [], "the owner reads them");
    await w.t.pool.query("delete from base.cm__gov_requests where org_id = $1 and idempotency_key like 'numeric-%'", [w.shop.orgId]); // the list is paged: leave room for the other tests' requests
  });

  test("an agent that holds customer_pii reads it", async () => {
    assert.equal((await as(owner, "POST", `/keys/${agentId}/scopes`, { scope: "customer_pii" })).status, 200);
    assert.deepEqual(await reasons(agent), [REQUESTED, REQUESTED]);
  });

  test("an agent that holds customer_pii reads every canary", async () => {
    const list = await listed(agent);
    const one = await Promise.all(planted.map((p) => as(agent, "GET", `/approvals/${p.id}`)));
    const isWithheld = (c: string) =>
      c.startsWith("CANARY<cm.shop.secret_set|params.ref|")
      || c.startsWith("CANARY<cm.shipping.managed_wallet_add|params.stripeCustomerId|")
      || c.startsWith("CANARY<cm.shipping.managed_wallet_add|params.paymentMethodReference|");
    const lost = planted.flatMap((p) => p.canaries).filter((c) => !isWithheld(c)).filter((c) => !list.includes(c) || !one.some((r) => r.text.includes(c)));
    assert.deepEqual(lost.slice(0, 10), [], "with the scope the agent reads every canary");
    assert.ok(list.includes("CANARY<decisionNote>"));
    assert.ok(list.includes("CANARY<cm.return.decline|params.declineNote|"), "the decline note");
    assert.ok(list.includes("CANARY<cm.order_edit.commit|params.body.staffNote|"), "the nested staff note");
  });
});