import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { defineEval, type EveEvalContext, type EveEvalTurn } from "eve/evals";
import type { EngineWorld } from "../../../packages/mcp/src/test-support.ts";

export function shopCase(test: (t: EveEvalContext, w: EngineWorld) => Promise<void>) {
  return defineEval({
    async test(t) {
      // The native engine loads its SQL migrations and WASM relative to its source files.
      const modulePath = pathToFileURL(resolve("evals/shop.ts")).href;
      const { withShop }: typeof import("./shop.ts") = await import(modulePath);
      await withShop((w) => test(t, w));
      t.succeeded();
    },
  });
}

export async function receipts(w: EngineWorld) {
  const { rows } = await w.t.pool.query(
    "select request_id, action, event, decision, approver_id from base.cm__gov_receipts where org_id=$1 and requester_id=$2 order by created_at,id",
    [w.shop.orgId, w.agent.id],
  );
  return rows;
}

export async function allowInEve(w: EngineWorld, turn: EveEvalTurn, action: string) {
  const name = "archway__" + action.replaceAll(".", "_");
  turn.calledTool(name, { status: "pending", count: 1 });
  turn.session.requireInteraction({ toolName: name });
  assert.deepEqual(await receipts(w), [], "The engine has no request before the Eve decision");
  const sent = await turn.session.respondAll("approve");
  sent.expectOk();
  sent.calledTool(name, { status: "completed", count: 1 });
  const entries = await receipts(w);
  assert.equal(entries[0]?.action, action);
  assert.equal(entries[0]?.event, "requested");
  const id: string = entries[0].request_id;
  assert.ok(sent.reply?.includes(id), "The operator must name the engine receipt");
  return id;
}

export async function allowInEngine(w: EngineWorld, id: string) {
  const waiting = await receipts(w);
  assert.deepEqual(waiting.map((r) => [r.request_id, r.event, r.decision]), [[id, "requested", "needs_approval"]]);
  const decision = await w.asPerson("owner", "POST", `/approvals/${id}/approve`, { note: "Approved the proposed change" });
  assert.equal(decision.status, 200);
  const audit = await receipts(w);
  assert.deepEqual(audit.map((r) => [r.request_id, r.event]), [[id, "requested"], [id, "approved"], [id, "executed"]]);
  assert.equal(audit[1].approver_id, w.owner.id);
}

export async function setThreshold(w: EngineWorld) {
  const response = await w.asPerson("owner", "PUT", `/variants/${w.shop.A.id}/low-stock-threshold`, {
    locationId: w.shop.locationId, lowStockThreshold: 4,
  });
  assert.equal(response.status, 200);
}
