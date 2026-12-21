// A failed request stores a code and a fixed sentence, never the raw message: a driver's message carries the query's parameters (a duplicate customer email, with the person's
// name and note), and what the ledger stores is read later by whoever may list approvals. Real app, real Postgres.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { govRequests } from "../db/schema.ts";
import { and, eq } from "drizzle-orm";
import { createKey } from "./keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

const EMAIL = "dup.customer@example.com";
const NAME = "Quentin Zzyzx";
const NOTE = "Quentin asked us never to email him on Fridays";

describe("a failed request is stored as a code and a fixed sentence", () => {
  let w: OrderWorld;
  let owner: string; let agent: string; let failedId: string; let agentId: string;
  before(async () => {
    w = await orderWorld("piifail");
    const o = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Olive" });
    const ag = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: o.id });
    [owner, agent, agentId] = [o.key, ag.key, ag.id];
    const body = { email: EMAIL, firstName: "Quentin", lastName: "Zzyzx", note: NOTE };
    assert.equal((await w.admin("POST", "/customers", body)).status, 201);
    const again = await w.admin("POST", "/customers", body);
    assert.ok(again.status >= 400, `the duplicate is refused: ${again.status}`);
    const [row] = await w.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.status, "failed")));
    failedId = row.id;
  });
  after(async () => { await w.done(); });

  const as = async (key: string, path: string) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { headers: { authorization: `Bearer ${key}` } });
    return { status: res.status, text: await res.text() };
  };

  test("the ledger holds a code and a fixed sentence, with none of the customer's details", async () => {
    const [row] = await w.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.id, failedId)));
    const stored = JSON.stringify(row.outcome);
    for (const text of [EMAIL, NAME.split(" ")[0], NAME.split(" ")[1], NOTE, "Failed query", "params:"]) assert.equal(stored.includes(text), false, `the stored outcome holds "${text}": ${stored}`);
    const outcome = row.outcome as { ok: boolean; code?: string; error: string };
    assert.equal(outcome.ok, false);
    assert.ok(outcome.code && outcome.error, stored);
  });

  test("an agent without the scope reads no error text, on the list, on the request and over a replay; a person reads the code and the sentence", async () => {
    for (const path of ["/approvals?status=failed", "/approvals?status=all", `/approvals/${failedId}`]) {
      const seen = (await as(agent, path)).text;
      for (const text of [EMAIL, "Quentin", "Zzyzx", "Failed query", "params:"]) assert.equal(seen.includes(text), false, `${path} shows "${text}"`);
    }
    const agentView = JSON.parse((await as(agent, `/approvals/${failedId}`)).text).approval;
    assert.equal(agentView.outcome.ok, false);
    assert.ok(agentView.outcome.code, "the code is shown");
    assert.equal(agentView.outcome.error, "A record with that handle, name or email already exists.", "the fixed sentence is not personal, so the agent reads it");
    assert.equal(agentView.outcome.code, "TAKEN", "a duplicate email is the 409 TAKEN a direct caller gets");
    const ownerView = JSON.parse((await as(owner, `/approvals/${failedId}`)).text).approval;
    assert.ok(ownerView.outcome.code && ownerView.outcome.error);
  });

  test("a row stored before the code existed (the raw driver message) is hidden from the agent on read", async () => {
    const raw = `Failed query: insert into "base"."cm__customers" values ($1, $2, $3) params: ${EMAIL},Quentin,${NOTE}`;
    await w.db.update(govRequests).set({ outcome: { ok: false, error: raw } }).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.id, failedId)));
    for (const path of ["/approvals?status=failed", `/approvals/${failedId}`]) {
      const seen = (await as(agent, path)).text;
      for (const text of [EMAIL, "Quentin", "Failed query"]) assert.equal(seen.includes(text), false, `${path} shows "${text}"`);
    }
    assert.ok((await as(owner, `/approvals/${failedId}`)).text.includes("Failed query"), "a person reads what was stored");
    const old = JSON.parse((await as(agent, `/approvals/${failedId}`)).text).approval.outcome;
    assert.deepEqual(old, { ok: false, error: null }, "an old row shows the agent that it failed and nothing else");
    // The name pass runs over the whole outcome: any other key an old row holds is hidden too.
    await w.db.update(govRequests).set({ outcome: { ok: false, error: raw, code: "INVALID", detail: { email: EMAIL }, extra: EMAIL } }).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.id, failedId)));
    const wide = (await as(agent, `/approvals/${failedId}`)).text;
    for (const text of [EMAIL, "Failed query"]) assert.equal(wide.includes(text), false, `the outcome shows "${text}"`);
    // The replay of a failed request names no stored raw message either.
    const replay = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/approvals/${failedId}/execute`, { method: "POST", headers: { authorization: `Bearer ${owner}` } });
    assert.equal((await replay.text()).includes(EMAIL), false);
    void agentId;
  });
});
