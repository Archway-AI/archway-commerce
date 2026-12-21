// BASE0 unit 1: the Base adapter classifies Base's replies by HTTP status (and Base's {kind, code} body when it has one), not by whether the body has a
// `message`. Base's error bodies carry no message, so before this every 4xx read as an outage (503), a policy refusal was not recorded as a denial,
// and report() settled a request locally when Base had refused its report.
//
// What this proves: how the adapter maps a status and a body shape. What it does not prove: that Base really sends these bodies. The shapes come from
// Base's request-receipt contract and routes (commerce-shape-diff.md), read from code and not run against a real Base. The fake only plays them back.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { testDatabase } from "../checkout/test-support.ts";
import { govReceipts, govRequests, orgs } from "../db/schema.ts";
import { baseGovernance } from "./base.ts";
import { FakeBase } from "./fake-base.ts";
import { GovernanceError } from "./port.ts";
import type { Actor, Governance } from "./port.ts";

describe("the Base adapter classifies replies by HTTP status", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let fake: FakeBase;
  let orgId: string;
  let gov: Governance;
  let agent: Actor;
  let staff: Actor;
  const key = () => `k-${randomUUID()}`;
  const params = () => ({ title: "T", handle: `t-${randomUUID().slice(0, 8)}` });
  const rows = () => t.db.select().from(govRequests).where(eq(govRequests.orgId, orgId));
  const receipts = (event: "denied") => t.db.select().from(govReceipts).where(and(eq(govReceipts.orgId, orgId), eq(govReceipts.event, event)));

  before(async () => { t = await testDatabase("b0err"); fake = await new FakeBase().start(); });
  after(async () => { await fake.stop(); await t.drop(); });

  const fresh = async () => {
    orgId = randomUUID();
    await t.db.insert(orgs).values({ id: orgId, name: `org ${orgId}` });
    gov = baseGovernance(t.db, { url: fake.url, key: fake.agentKey });
    staff = { kind: "person", id: randomUUID(), display: "Sam Staff", role: "staff", orgId };
    agent = { kind: "agent", id: randomUUID(), display: "bot", role: "agent", orgId, onBehalfOf: staff.id };
    fake.force = null;
    fake.setRule(orgId, "cm.product.create", { level: 2 });
    fake.setRule(orgId, "cm.price.set", { level: 1 });
  };
  const submit = () => gov.submit({ action: "cm.product.create", params: params(), actor: agent, idempotencyKey: key() });

  type Row = { name: string; status: number; body?: unknown; text?: string; expect: { status: number; code: string } | "unavailable"; denial?: boolean };
  const rejects = (p: Promise<unknown>, expect: Row["expect"]) => assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof GovernanceError, `expected a GovernanceError, got ${String(e)}`);
    if (expect === "unavailable") { assert.deepEqual([e.status, e.code], [503, "decider_unavailable"]); return true; }
    assert.deepEqual([e.status, e.code], [expect.status, expect.code], e.message);
    assert.ok(e.message.length > 0);
    return true;
  });

  const table: Row[] = [
    // Base's own bodies: {kind, code} and no message.
    { name: "400 invalid_request is an invalid request", status: 400, body: { kind: "error", code: "invalid_request" }, expect: { status: 400, code: "invalid_request" } },
    { name: "403 forbidden (a policy denial is served this way) is a refusal and is recorded", status: 403, body: { kind: "forbidden" }, expect: { status: 403, code: "forbidden" }, denial: true },
    { name: "403 refused with a code is a refusal and is recorded", status: 403, body: { kind: "refused", code: "not_requester" }, expect: { status: 403, code: "not_requester" }, denial: true },
    { name: "422 rejected is a policy refusal, not a 403 by accident: recorded as a denial", status: 422, body: { kind: "rejected", code: "POLICY_DENIED" }, expect: { status: 403, code: "policy_denied" }, denial: true },
    { name: "404 not_found is a not found", status: 404, body: { kind: "error", code: "not_found" }, expect: { status: 404, code: "not_found" } },
    { name: "409 idempotency_conflict (no code field) is a conflict", status: 409, body: { kind: "idempotency_conflict" }, expect: { status: 409, code: "idempotency_conflict" } },
    { name: "409 digest_mismatch is a conflict", status: 409, body: { kind: "error", code: "digest_mismatch" }, expect: { status: 409, code: "digest_mismatch" } },
    { name: "409 refused with a code is a conflict", status: 409, body: { kind: "refused", code: "already_settled" }, expect: { status: 409, code: "already_settled" } },
    { name: "413 payload_too_large is an invalid request on our side", status: 413, body: { kind: "error", code: "payload_too_large" }, expect: { status: 400, code: "payload_too_large" } },
    // The fake's older shape ({code, message}, upper case) still reads the same way.
    { name: "403 with code and message keeps its message", status: 403, body: { code: "POLICY_DENIED", message: "a service-account key has no policy subject" }, expect: { status: 403, code: "policy_denied" }, denial: true },
    // What stays an outage: Base could not be asked, or its answer cannot be trusted to be Base's.
    { name: "401 stays unavailable", status: 401, body: { kind: "error", code: "unauthorized" }, expect: "unavailable" },
    { name: "429 is transient: unavailable", status: 429, body: { kind: "error", code: "rate_limited" }, expect: "unavailable" },
    { name: "500 stays unavailable", status: 500, body: { kind: "error", code: "internal_error" }, expect: "unavailable" },
    { name: "502 with a page from a proxy stays unavailable", status: 502, text: "<html>bad gateway</html>", expect: "unavailable" },
    { name: "a 403 that is not JSON stays unavailable (a proxy said it)", status: 403, text: "<html>forbidden</html>", expect: "unavailable" },
    { name: "a 404 that is not JSON stays unavailable", status: 404, text: "not found", expect: "unavailable" },
    { name: "a 4xx nobody mapped is not read as a refusal", status: 418, body: { kind: "error", code: "teapot" }, expect: "unavailable" },
    { name: "a 4xx whose body is not an object stays unavailable", status: 403, body: ["no"], expect: "unavailable" },
  ];

  for (const row of table) {
    test(`submit: ${row.name}`, async () => {
      await fresh();
      fake.force = { match: /^POST \/requests$/, status: row.status, ...(row.text !== undefined ? { text: row.text } : { body: row.body }) };
      await rejects(submit(), row.expect);
      assert.deepEqual(await rows(), [], "nothing is stored for an answer that was not an approval");
      assert.equal((await receipts("denied")).length, row.denial ? 1 : 0, row.denial ? "a refusal is recorded as a denial" : "only a refusal is recorded as a denial");
    });
  }

  test("a refusal's message says what Base answered when Base sent no message", async () => {
    await fresh();
    fake.force = { match: /^POST \/requests$/, status: 403, body: { kind: "forbidden" } };
    await assert.rejects(submit(), (e: unknown) => e instanceof GovernanceError && /HTTP 403/.test(e.message) && /forbidden/.test(e.message));
  });

  test("preview: a refusal is a deny with Base's code, an outage a deny with decider_unavailable", async () => {
    await fresh();
    fake.force = { match: /^POST \/preview$/, status: 403, body: { kind: "forbidden" } };
    const refused = await gov.preview("cm.product.create", params(), agent);
    assert.deepEqual([refused.decision, refused.code], ["deny", "forbidden"]);
    fake.force = { match: /^POST \/preview$/, status: 500, body: { kind: "error", code: "internal_error" } };
    const down = await gov.preview("cm.product.create", params(), agent);
    assert.deepEqual([down.decision, down.code], ["deny", "decider_unavailable"]);
  });

  describe("decide", () => {
    const pending = async () => {
      await fresh();
      const r = await gov.submit({ action: "cm.price.set", params: { id: "v", expectedVersion: 1, body: {} }, actor: agent, idempotencyKey: key() });
      assert.equal(r.status, "pending");
      return r;
    };
    for (const [status, body, expect] of [
      [404, { kind: "error", code: "not_found" }, { status: 404, code: "not_found" }],
      [403, { kind: "forbidden" }, { status: 403, code: "forbidden" }],
      [409, { kind: "refused", code: "already_settled" }, { status: 409, code: "already_settled" }],
      [500, { kind: "error", code: "internal_error" }, "unavailable"],
    ] as const) {
      test(`HTTP ${status} from Base leaves the request pending and says what it was`, async () => {
        const r = await pending();
        fake.force = { match: /\/decide$/, status, body };
        await rejects(gov.decide(orgId, r.id, { ...staff, id: randomUUID() }, "approve"), expect);
        assert.equal((await gov.get(orgId, r.id)).status, "pending");
      });
    }
  });

  describe("report", () => {
    const approved = async () => {
      await fresh();
      const r = await submit();
      assert.deepEqual([r.status, r.executor], ["approved", "commerce"]);
      return r;
    };
    for (const [name, status, body, expect] of [
      ["409 approval_mismatch", 409, { kind: "refused", code: "approval_mismatch" }, { status: 409, code: "approval_mismatch" }],
      ["409 not_handed_off", 409, { kind: "refused", code: "not_handed_off" }, { status: 409, code: "not_handed_off" }],
      ["403 forbidden", 403, { kind: "forbidden" }, { status: 403, code: "forbidden" }],
      ["404 not_found", 404, { kind: "error", code: "not_found" }, { status: 404, code: "not_found" }],
    ] as const) {
      test(`${name} from Base is a refusal: the request is not settled here and the caller hears the refusal`, async () => {
        const r = await approved();
        fake.force = { match: /\/report$/, status, body };
        await rejects(gov.report(orgId, r.id, { ok: true }), expect);
        const [row] = await rows();
        assert.equal(row.status, "approved", "Base's refusal is not settled on Base's behalf");
        assert.equal(row.outcome, null);
      });
    }
  });
});
