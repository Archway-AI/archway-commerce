import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { testDatabase } from "../checkout/test-support.ts";
import { govOutcomeOutbox, govReceipts, govRequests, orgs } from "../db/schema.ts";
import {
  actionLedgerGovernance,
  actionPayloadDigest,
  buildActionLedgerProposal,
  canonicalizeRfc8785,
  signWarrantToken,
  verifyWarrantToken,
} from "./action-ledger.ts";
import type { WarrantClaims } from "./action-ledger.ts";
import { GovernanceError } from "./port.ts";
import type { Actor, Governance } from "./port.ts";
import { governed, runApproved } from "./run.ts";
import type { Executors, GovRuntime } from "./run.ts";
import { governanceFromEnv } from "./runtime.ts";

const ACTIVE_SECRET = "test-active-warrant-secret-0123456789abcdef";
const PREVIOUS_SECRET = "test-previous-warrant-secret-fedcba9876543210";
const UNKNOWN_SECRET = "test-unknown-warrant-secret-9999999999999999";
const API_KEY = "al_test_agent_key_local_mock";
const LEDGER_ORG_ID = "org_01JTESTACTIONLEDGER00000001";
const LEDGER_AGENT_ID = "agt_commerce_engine";

type MockActionState = {
  id: string;
  orgId: string;
  agentId: string;
  action: string;
  target: string;
  input: Record<string, unknown>;
  payloadSha256: string;
  risk: string;
  amountCents: number | null;
  currency: string | null;
  summary: string | null;
  status: "approved" | "pending_approval" | "denied" | "succeeded" | "failed" | "outcome_unknown" | "expired";
  policyReason: string;
  expiresAt: string;
  warrantId?: string;
  warrant?: string;
  decision?: {
    verdict: "approve" | "decline";
    approverUserId: string;
    channel: "cockpit" | "slack";
    declineReason: string | null;
    note: string | null;
    createdAt: string;
  };
};

type ForcedResponse = {
  match: RegExp;
  status: number;
  body?: unknown;
  rawText?: string;
  times?: number;
  destroy?: boolean;
};

type RecordedProposal = {
  idempotencyKey: string | undefined;
  body: Record<string, unknown>;
};

type RecordedCompletion = {
  actionId: string;
  body: Record<string, unknown>;
};

class MockActionLedger {
  private server: Server | null = null;
  url = "";
  apiKey = API_KEY;
  signingSecret = ACTIVE_SECRET;
  defaultDecision: "auto" | "require_approval" | "deny" = "auto";
  warrantTtlMs = 5 * 60_000;
  clock = () => new Date("2027-01-02T12:00:00Z");
  force: ForcedResponse | null = null;
  tamperWarrant: ((warrant: string, claims: WarrantClaims) => string) | null = null;
  tamperPayloadSha256: string | null = null;
  omitWarrant = false;

  readonly actions = new Map<string, MockActionState>();
  readonly proposals: RecordedProposal[] = [];
  readonly completions: RecordedCompletion[] = [];
  readonly byIdempotency = new Map<string, string>();
  private seq = 0;

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const addr = this.server.address();
    if (!addr || typeof addr === "string") throw new Error("mock server failed to bind");
    this.url = `http://127.0.0.1:${addr.port}`;
    return this;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => this.server!.close((err) => (err ? reject(err) : resolve())));
    this.server = null;
  }

  reset(): void {
    this.signingSecret = ACTIVE_SECRET;
    this.defaultDecision = "auto";
    this.warrantTtlMs = 5 * 60_000;
    this.force = null;
    this.tamperWarrant = null;
    this.tamperPayloadSha256 = null;
    this.omitWarrant = false;
    this.actions.clear();
    this.proposals.length = 0;
    this.completions.length = 0;
    this.byIdempotency.clear();
    this.seq = 0;
  }

  mintWarrant(action: MockActionState, secret = this.signingSecret, overrideClaims: Partial<WarrantClaims> = {}): string {
    const issuedAt = this.clock();
    const expiresAt = new Date(issuedAt.getTime() + this.warrantTtlMs);
    const claims: WarrantClaims = {
      warrantId: action.warrantId ?? `war_${++this.seq}`,
      actionId: action.id,
      orgId: action.orgId,
      agentId: action.agentId,
      action: action.action,
      payloadSha256: action.payloadSha256,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      ...overrideClaims,
    };
    const token = signWarrantToken(claims, secret);
    return this.tamperWarrant ? this.tamperWarrant(token, claims) : token;
  }

  approveInCockpit(actionId: string, opts: { approverUserId?: string; note?: string; secret?: string } = {}): string {
    const record = this.actions.get(actionId);
    if (!record) throw new Error(`missing action ${actionId}`);
    record.status = "approved";
    record.decision = {
      verdict: "approve",
      approverUserId: opts.approverUserId ?? "usr_human_approver",
      channel: "cockpit",
      declineReason: null,
      note: opts.note ?? "Approved in Cockpit",
      createdAt: this.clock().toISOString(),
    };
    record.warrantId = `war_${++this.seq}`;
    record.warrant = this.mintWarrant(record, opts.secret ?? this.signingSecret);
    return record.warrant;
  }

  declineInCockpit(actionId: string, reason = "wrong_judgment", note = "Declined in Cockpit"): void {
    const record = this.actions.get(actionId);
    if (!record) throw new Error(`missing action ${actionId}`);
    record.status = "denied";
    record.decision = {
      verdict: "decline",
      approverUserId: "usr_human_approver",
      channel: "cockpit",
      declineReason: reason,
      note,
      createdAt: this.clock().toISOString(),
    };
    record.warrant = undefined;
  }

  private sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json", "x-archway-version": "2026-12-12" });
    res.end(JSON.stringify(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, this.url);
    const routeKey = `${req.method ?? "GET"} ${parsedUrl.pathname}${parsedUrl.search}`;

    if (this.force && this.force.match.test(routeKey)) {
      const f = this.force;
      if (f.times !== undefined) {
        f.times--;
        if (f.times <= 0) this.force = null;
      }
      if (f.destroy) {
        req.socket.destroy();
        return;
      }
      if (f.rawText !== undefined) {
        res.writeHead(f.status, { "content-type": "text/html" }).end(f.rawText);
        return;
      }
      this.sendJson(res, f.status, f.body ?? {});
      return;
    }

    if (req.headers.authorization !== `Bearer ${this.apiKey}`) {
      this.sendJson(res, 401, { code: "invalid_api_key", message: "Unauthorized" });
      return;
    }

    if (req.method === "POST" && parsedUrl.pathname === "/v1/actions") {
      const body = JSON.parse(await text(req)) as Record<string, unknown>;
      const payloadSha256 =
        this.tamperPayloadSha256 ??
        actionPayloadDigest({
          action: String(body.action),
          target: String(body.target),
          input: (body.input ?? {}) as Record<string, unknown>,
          ...(typeof body.amountCents === "number" ? { amountCents: body.amountCents } : {}),
          ...(typeof body.currency === "string" ? { currency: body.currency } : {}),
        });

      if (parsedUrl.searchParams.get("dryRun") === "true") {
        const decision = body.requireApproval && this.defaultDecision === "auto" ? "require_approval" : this.defaultDecision;
        this.sendJson(res, 200, {
          dryRun: true,
          payloadSha256,
          policyVersion: 1,
          evaluation: {
            decision,
            reason: decision === "auto" ? "policy_auto_allowed" : decision === "deny" ? "policy_denied" : "policy_requires_approval",
            effectiveRisk: body.risk ?? "standard",
          },
        });
        return;
      }

      const idempotencyKey = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"] : undefined;
      this.proposals.push({ idempotencyKey, body });

      if (idempotencyKey && this.byIdempotency.has(idempotencyKey)) {
        const existing = this.actions.get(this.byIdempotency.get(idempotencyKey)!)!;
        this.sendJson(res, existing.status === "pending_approval" ? 202 : existing.status === "denied" ? 403 : 200, {
          action: existing,
          ...(existing.warrant && !this.omitWarrant ? { warrant: existing.warrant } : {}),
          replayed: true,
        });
        return;
      }

      const id = `act_${++this.seq}`;
      const decision = body.requireApproval && this.defaultDecision === "auto" ? "require_approval" : this.defaultDecision;
      const status = decision === "auto" ? "approved" : decision === "deny" ? "denied" : "pending_approval";
      const record: MockActionState = {
        id,
        orgId: LEDGER_ORG_ID,
        agentId: LEDGER_AGENT_ID,
        action: String(body.action),
        target: String(body.target),
        input: (body.input ?? {}) as Record<string, unknown>,
        payloadSha256,
        risk: String(body.risk ?? "standard"),
        amountCents: typeof body.amountCents === "number" ? body.amountCents : null,
        currency: typeof body.currency === "string" ? body.currency : null,
        summary: typeof body.summary === "string" ? body.summary : null,
        status,
        policyReason:
          status === "approved"
            ? "policy_auto_allowed"
            : status === "denied"
              ? "policy_denied"
              : "policy_requires_approval",
        expiresAt: new Date(this.clock().getTime() + this.warrantTtlMs).toISOString(),
      };
      if (status === "approved") {
        record.warrantId = `war_${++this.seq}`;
        record.warrant = this.mintWarrant(record);
      }
      this.actions.set(id, record);
      if (idempotencyKey) this.byIdempotency.set(idempotencyKey, id);

      this.sendJson(res, status === "pending_approval" ? 202 : status === "denied" ? 403 : 200, {
        action: record,
        ...(record.warrant && !this.omitWarrant ? { warrant: record.warrant } : {}),
        replayed: false,
      });
      return;
    }

    const getMatch = /^\/v1\/actions\/([^/]+)$/.exec(parsedUrl.pathname);
    if (req.method === "GET" && getMatch) {
      const actionId = decodeURIComponent(getMatch[1]!);
      const record = this.actions.get(actionId);
      if (!record) {
        this.sendJson(res, 404, { code: "action_not_found", message: "Action not found" });
        return;
      }
      this.sendJson(res, 200, {
        action: record,
        ...(record.status === "approved" && record.warrant && !this.omitWarrant ? { warrant: record.warrant } : {}),
        receipts: [],
      });
      return;
    }

    const completeMatch = /^\/v1\/actions\/([^/]+)\/complete$/.exec(parsedUrl.pathname);
    if (req.method === "POST" && completeMatch) {
      const actionId = decodeURIComponent(completeMatch[1]!);
      const record = this.actions.get(actionId);
      if (!record) {
        this.sendJson(res, 404, { code: "action_not_found", message: "Action not found" });
        return;
      }
      const body = JSON.parse(await text(req)) as Record<string, unknown>;
      if (typeof body.warrant !== "string" || body.warrant.length < 16) {
        this.sendJson(res, 400, { code: "validation_error", message: "warrant is required" });
        return;
      }
      if (record.status === "succeeded" || record.status === "failed") {
        this.sendJson(res, 409, { code: "warrant_already_consumed", message: "Warrant already consumed" });
        return;
      }
      this.completions.push({ actionId, body });
      const outcome = String(body.outcome);
      record.status = outcome === "succeeded" ? "succeeded" : outcome === "failed" ? "failed" : "outcome_unknown";
      record.warrant = undefined;
      this.sendJson(res, 200, { action: record, receipt: { id: `rcpt_${++this.seq}` } });
      return;
    }

    this.sendJson(res, 404, { code: "not_found", message: "Unknown mock route" });
  }
}

describe("Action Ledger governance adapter (ARCHWAY_GOVERNANCE=action_ledger)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let mock: MockActionLedger;
  let orgId: string;
  let clock: Date;
  let owner: Actor;
  let agent: Actor;
  let ran: string[];
  let executorMode: "ok" | "unknown" | "fail";

  const key = () => `al-k-${randomUUID()}`;
  const productParams = () => ({ title: "Trail Jacket", handle: `trail-${randomUUID().slice(0, 8)}` });

  before(async () => {
    t = await testDatabase("algov");
    mock = await new MockActionLedger().start();
  });

  after(async () => {
    await mock.stop();
    await t.drop();
  });

  const fresh = async () => {
    orgId = randomUUID();
    await t.db.insert(orgs).values({ id: orgId, name: `org ${orgId}` });
    clock = new Date("2027-01-02T12:00:00Z");
    mock.reset();
    mock.clock = () => clock;
    ran = [];
    executorMode = "ok";
    owner = { kind: "person", id: randomUUID(), display: "Owner Alice", role: "owner", orgId };
    agent = { kind: "agent", id: randomUUID(), display: "Support Bot", role: "agent", orgId, onBehalfOf: owner.id };
  };

  const makeGov = (overrides: Partial<Parameters<typeof actionLedgerGovernance>[1]> = {}): Governance =>
    actionLedgerGovernance(
      t.db,
      {
        url: mock.url,
        apiKey: API_KEY,
        warrantSecret: ACTIVE_SECRET,
        warrantPreviousSecrets: [PREVIOUS_SECRET],
        timeoutMs: 1_000,
        ...overrides,
      },
      { now: () => clock },
    );

  const executors = (): Executors => ({
    "cm.product.create": async () => {
      ran.push("cm.product.create");
      if (executorMode === "unknown") throw Object.assign(new Error("provider timed out"), { outcomeUnknown: true });
      if (executorMode === "fail") throw new Error("provider rejected");
      return { status: 201, body: { id: "prod_123", ok: true } };
    },
    "cm.payment.refund": async () => {
      ran.push("cm.payment.refund");
      return { status: 200, body: { refundId: "re_456", status: "succeeded" } };
    },
  });

  const runtime = (gov: Governance): GovRuntime => ({ db: t.db, gov, executors: executors() });

  test("(a) auto-allow verifies war_v1 warrant offline, executes in Commerce, stamps receipt provenance, and completes action", async () => {
    await fresh();
    const gov = makeGov();
    const k = key();
    const params = { orderId: "ord_99", amountMinor: 2500, currency: "usd" };

    const out = await governed(runtime(gov), {
      action: "cm.payment.refund",
      params,
      actor: agent,
      idempotencyKey: k,
    });

    assert.equal(out.kind, "executed");
    assert.deepEqual(ran, ["cm.payment.refund"]);
    assert.equal(out.request.executor, "commerce");
    assert.equal(out.request.status, "executed");
    assert.ok(out.request.baseRequestId?.startsWith("act_"));

    assert.equal(mock.proposals.length, 1);
    const sent = mock.proposals[0]!;
    assert.equal(sent.idempotencyKey, k);
    assert.equal(sent.body.action, "cm.payment.refund");
    assert.equal(sent.body.target, "order:ord_99");
    assert.equal(sent.body.risk, "high");
    assert.equal(sent.body.amountCents, 2500);
    assert.equal(sent.body.currency, "USD");
    assert.match(String(sent.body.summary), /Support Bot requested cm\.payment\.refund on order:ord_99/);

    assert.equal(mock.completions.length, 1);
    const done = mock.completions[0]!;
    assert.equal(done.actionId, out.request.baseRequestId);
    assert.equal(done.body.outcome, "succeeded");
    assert.equal(done.body.providerRef, "re_456");
    assert.match(String(done.body.warrant), /^war_v1\./);

    const receipts = await t.db.select().from(govReceipts).where(eq(govReceipts.orgId, orgId));
    assert.ok(receipts.length >= 2);
    for (const r of receipts) {
      assert.equal(r.mode, "base", "compatible with cm__gov_receipts_mode_check");
      assert.equal((r.detail as Record<string, unknown>)?.decider, "action_ledger");
    }
  });

  test("(b) key-rotation verifies war_v1 warrants signed with previous rotation secret while rejecting unknown secrets", async () => {
    await fresh();
    mock.signingSecret = PREVIOUS_SECRET;
    const gov = makeGov({ warrantSecret: ACTIVE_SECRET, warrantPreviousSecrets: [PREVIOUS_SECRET] });

    const out = await governed(runtime(gov), {
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    assert.equal(out.kind, "executed");
    assert.deepEqual(ran, ["cm.product.create"]);

    const proposal = buildActionLedgerProposal("cm.product.create", { title: "B", a: 1 }, agent);
    const digest = actionPayloadDigest(proposal);
    const claims: WarrantClaims = {
      warrantId: "war_rot",
      actionId: "act_rot",
      orgId: LEDGER_ORG_ID,
      agentId: LEDGER_AGENT_ID,
      action: "cm.product.create",
      payloadSha256: digest,
      issuedAt: clock.toISOString(),
      expiresAt: new Date(clock.getTime() + 60_000).toISOString(),
    };
    const activeToken = signWarrantToken(claims, ACTIVE_SECRET);
    const prevToken = signWarrantToken(claims, PREVIOUS_SECRET);
    const unknownToken = signWarrantToken(claims, UNKNOWN_SECRET);

    const rActive = verifyWarrantToken(activeToken, [ACTIVE_SECRET, PREVIOUS_SECRET], { now: clock, expectedAction: "cm.product.create", expectedPayloadSha256: digest });
    const rPrev = verifyWarrantToken(prevToken, [ACTIVE_SECRET, PREVIOUS_SECRET], { now: clock, expectedAction: "cm.product.create", expectedPayloadSha256: digest });
    const rUnknown = verifyWarrantToken(unknownToken, [ACTIVE_SECRET, PREVIOUS_SECRET], { now: clock, expectedAction: "cm.product.create", expectedPayloadSha256: digest });

    assert.equal(rActive.ok, true);
    if (rActive.ok) assert.equal(rActive.keyIndex, 0);
    assert.equal(rPrev.ok, true);
    if (rPrev.ok) assert.equal(rPrev.keyIndex, 1);
    assert.deepEqual(rUnknown, { ok: false, reason: "invalid_signature" });
  });

  test("(c) tampered signature, mismatched digest, expired warrant, or wrong action fail closed with 403 and execute nothing", async () => {
    await fresh();
    const gov = makeGov();

    // 1. Tampered signature
    mock.tamperWarrant = (token) => `${token.slice(0, -4)}AAAA`;
    await assert.rejects(
      governed(runtime(gov), { action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "invalid_signature",
    );

    // 2. Tampered payloadSha256 in warrant claims
    mock.tamperWarrant = (_token, claims) => signWarrantToken({ ...claims, payloadSha256: "f".repeat(64) }, ACTIVE_SECRET);
    await assert.rejects(
      governed(runtime(gov), { action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "payload_digest_mismatch",
    );

    // 3. Expired warrant
    mock.tamperWarrant = (_token, claims) =>
      signWarrantToken({ ...claims, expiresAt: new Date(clock.getTime() - 1_000).toISOString() }, ACTIVE_SECRET);
    await assert.rejects(
      governed(runtime(gov), { action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "warrant_expired",
    );

    // 4. Wrong action bound in warrant
    mock.tamperWarrant = (_token, claims) => signWarrantToken({ ...claims, action: "cm.product.delete" }, ACTIVE_SECRET);
    await assert.rejects(
      governed(runtime(gov), { action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "action_mismatch",
    );

    // 5. Missing warrant when warrantSecret is configured
    mock.tamperWarrant = null;
    mock.omitWarrant = true;
    await assert.rejects(
      governed(runtime(gov), { action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "missing_warrant",
    );

    // 6. Action payloadSha256 mismatch on response envelope
    mock.omitWarrant = false;
    mock.tamperPayloadSha256 = "0".repeat(64);
    await assert.rejects(
      governed(runtime(gov), { action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "payload_digest_mismatch",
    );

    assert.deepEqual(ran, []);
    const stored = await t.db.select().from(govRequests).where(eq(govRequests.orgId, orgId));
    assert.equal(stored.length, 0, "no tampered approval is stored");
    const denials = await t.db
      .select()
      .from(govReceipts)
      .where(and(eq(govReceipts.orgId, orgId), eq(govReceipts.event, "denied")));
    assert.equal(denials.length, 6);
  });

  test("(d) pending -> human approval poll -> execute -> complete lifecycle, plus decline and decide() fail-closed", async () => {
    await fresh();
    mock.defaultDecision = "require_approval";
    const gov = makeGov();
    const rt = runtime(gov);

    const asked = await governed(rt, {
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    assert.equal(asked.kind, "pending");
    assert.equal(asked.request.status, "pending");
    assert.deepEqual(ran, []);

    // Local decide() must fail closed because human approval auth belongs to Action Ledger Cockpit/Slack
    await assert.rejects(
      gov.decide(orgId, asked.request.id, owner, "approve"),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "decided_in_action_ledger",
    );

    // Still pending before human decision
    assert.equal((await gov.get(orgId, asked.request.id)).status, "pending");

    // Human approves in Cockpit (using previous rotation key to verify rotation on poll too)
    mock.approveInCockpit(asked.request.baseRequestId!, { approverUserId: "usr_mike", secret: PREVIOUS_SECRET });

    // Polling get() transitions local request to approved and verifies war_v1 offline
    const polled = await gov.get(orgId, asked.request.id);
    assert.equal(polled.status, "approved");
    assert.equal(polled.approverId, "usr_mike");

    // Executing runs once and seals completion in Action Ledger
    const executed = await runApproved(rt, orgId, asked.request.id, owner);
    assert.equal(executed.kind, "executed");
    assert.deepEqual(ran, ["cm.product.create"]);
    assert.equal(mock.completions.length, 1);
    assert.equal(mock.completions[0]!.body.outcome, "succeeded");
    assert.equal(mock.actions.get(asked.request.baseRequestId!)?.status, "succeeded");

    // Second pending request declined in Cockpit transitions to rejected
    const second = await governed(rt, {
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    assert.equal(second.kind, "pending");
    mock.declineInCockpit(second.request.baseRequestId!, "wrong_judgment", "Do not publish yet");
    const rejected = await gov.get(orgId, second.request.id);
    assert.equal(rejected.status, "rejected");
    assert.match(rejected.decisionNote ?? "", /wrong_judgment/);

    // Third pending request expired in Action Ledger transitions to expired
    const third = await governed(rt, {
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    mock.actions.get(third.request.baseRequestId!)!.status = "expired";
    const expired = await gov.get(orgId, third.request.id);
    assert.equal(expired.status, "expired");
  });

  test("(e) Action Ledger outage, auth failure, rate limit, or malformed reply fails closed with 503 and never falls back to standalone", async () => {
    await fresh();
    const gov = makeGov();

    const faults: ForcedResponse[] = [
      { match: /^POST \/v1\/actions(?:\?|$)/, status: 500, body: { code: "internal_error" } },
      { match: /^POST \/v1\/actions(?:\?|$)/, status: 401, body: { code: "invalid_api_key" } },
      { match: /^POST \/v1\/actions(?:\?|$)/, status: 429, body: { code: "rate_limited" } },
      { match: /^POST \/v1\/actions(?:\?|$)/, status: 200, rawText: "<html>gateway error</html>" },
      { match: /^POST \/v1\/actions(?:\?|$)/, status: 200, body: { unexpected: true } },
      { match: /^POST \/v1\/actions(?:\?|$)/, status: 502, destroy: true },
    ];

    for (const fault of faults) {
      mock.force = { ...fault };
      await assert.rejects(
        governed(runtime(gov), { action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() }),
        (e: unknown) => e instanceof GovernanceError && e.status === 503 && e.code === "decider_unavailable",
      );
      const previewRes = await gov.preview("cm.product.create", productParams(), agent);
      assert.deepEqual([previewRes.decision, previewRes.code], ["deny", "decider_unavailable"]);
    }

    assert.deepEqual(ran, []);
    assert.equal((await t.db.select().from(govRequests).where(eq(govRequests.orgId, orgId))).length, 0);
  });

  test("(f) durable outcome reporting queues completion on transient 503 and delivers once via deliverOutcomes (including after restart)", async () => {
    await fresh();
    const gov = makeGov();
    mock.force = { match: /\/complete$/, status: 503, body: { code: "unavailable" } };

    const out = await governed(runtime(gov), {
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    assert.equal(out.kind, "executed");
    assert.equal(mock.completions.length, 0);

    const [queued] = await t.db.select().from(govOutcomeOutbox).where(eq(govOutcomeOutbox.orgId, orgId));
    assert.equal(queued.state, "pending");

    // Simulate process restart with a brand-new adapter instance (empty in-memory warrant cache)
    mock.force = null;
    clock = new Date(clock.getTime() + 60_000);
    const restartedGov = makeGov();
    const delivered = await restartedGov.deliverOutcomes!({ orgId });
    assert.deepEqual(delivered, { claimed: 1, delivered: 1, retrying: 0, refused: 0 });
    assert.equal(mock.completions.length, 1);
    assert.equal(mock.completions[0]!.body.outcome, "succeeded");

    const [afterRow] = await t.db.select().from(govOutcomeOutbox).where(eq(govOutcomeOutbox.orgId, orgId));
    assert.equal(afterRow.state, "delivered");

    // Idempotent: never re-delivered
    clock = new Date(clock.getTime() + 3_600_000);
    assert.deepEqual(await restartedGov.deliverOutcomes!({ orgId }), { claimed: 0, delivered: 0, retrying: 0, refused: 0 });
    assert.equal(mock.completions.length, 1);
  });

  test("(g) outcome_unknown is preserved in Commerce and reported honestly to Action Ledger (and retried on transient 503)", async () => {
    await fresh();
    const gov = makeGov();
    executorMode = "unknown";
    mock.force = { match: /\/complete$/, status: 503, body: { code: "unavailable" } };

    await assert.rejects(
      governed(runtime(gov), { action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() }),
      /provider timed out/,
    );

    const [row] = await t.db.select().from(govRequests).where(eq(govRequests.orgId, orgId));
    assert.equal(row.status, "outcome_unknown");
    assert.equal(row.claimedAt, null);
    assert.deepEqual(row.outcome, {
      unknown: true,
      reason: "The action may have run: its outcome is not known.",
      code: "outcome_unknown",
    });

    // Deliver queued outcome_unknown once Action Ledger recovers
    mock.force = null;
    clock = new Date(clock.getTime() + 60_000);
    const res = await gov.deliverOutcomes!({ orgId });
    assert.deepEqual(res, { claimed: 1, delivered: 1, retrying: 0, refused: 0 });
    assert.equal(mock.completions.length, 1);
    assert.equal(mock.completions[0]!.body.outcome, "unknown");
    assert.equal(mock.completions[0]!.body.errorCode, "outcome_unknown");
    assert.equal(mock.actions.get(row.baseRequestId!)?.status, "outcome_unknown");
  });

  test("(h) runtime env boot validation enforces required vars, URL scheme, secret lengths, rotation rules, timeout bounds, and standalone default", () => {
    assert.equal(governanceFromEnv({}, t.db).mode, "standalone");
    assert.equal(governanceFromEnv({ ARCHWAY_GOVERNANCE: "standalone" }, t.db).mode, "standalone");
    assert.throws(() => governanceFromEnv({ ARCHWAY_GOVERNANCE: "unknown_mode" }, t.db), /standalone, base, or action_ledger/);
    assert.throws(
      () => governanceFromEnv({ ARCHWAY_GOVERNANCE: "action_ledger" }, t.db),
      /ACTION_LEDGER_URL and ACTION_LEDGER_API_KEY/,
    );
    assert.throws(
      () => governanceFromEnv({ ARCHWAY_GOVERNANCE: "action_ledger", ACTION_LEDGER_URL: "ftp://bad.example", ACTION_LEDGER_API_KEY: API_KEY }, t.db),
      /http or https/,
    );
    assert.throws(
      () =>
        governanceFromEnv(
          {
            ARCHWAY_GOVERNANCE: "action_ledger",
            ACTION_LEDGER_URL: "https://ledger.example.com",
            ACTION_LEDGER_API_KEY: API_KEY,
            ACTION_LEDGER_WARRANT_SECRET: "too-short",
          },
          t.db,
        ),
      /at least 32 UTF-8 bytes/,
    );
    assert.throws(
      () =>
        governanceFromEnv(
          {
            ARCHWAY_GOVERNANCE: "action_ledger",
            ACTION_LEDGER_URL: "https://ledger.example.com",
            ACTION_LEDGER_API_KEY: API_KEY,
            ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS: PREVIOUS_SECRET,
          },
          t.db,
        ),
      /requires ACTION_LEDGER_WARRANT_SECRET/,
    );
    assert.throws(
      () =>
        governanceFromEnv(
          {
            ARCHWAY_GOVERNANCE: "action_ledger",
            ACTION_LEDGER_URL: "https://ledger.example.com",
            ACTION_LEDGER_API_KEY: API_KEY,
            ACTION_LEDGER_TIMEOUT_MS: "not-a-number",
          },
          t.db,
        ),
      /ACTION_LEDGER_TIMEOUT_MS/,
    );
    assert.throws(
      () =>
        governanceFromEnv(
          {
            ARCHWAY_GOVERNANCE: "action_ledger",
            ACTION_LEDGER_URL: "https://ledger.example.com",
            ACTION_LEDGER_API_KEY: API_KEY,
            ACTION_LEDGER_TIMEOUT_MS: "50",
          },
          t.db,
        ),
      /ACTION_LEDGER_TIMEOUT_MS/,
    );

    const configured = governanceFromEnv(
      {
        ARCHWAY_GOVERNANCE: "action_ledger",
        ACTION_LEDGER_URL: "https://ledger.example.com",
        ACTION_LEDGER_API_KEY: API_KEY,
        ACTION_LEDGER_WARRANT_SECRET: ACTIVE_SECRET,
        ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS: ` ${PREVIOUS_SECRET} , `,
        ACTION_LEDGER_TIMEOUT_MS: "4000",
      },
      t.db,
    );
    assert.equal(configured.mode, "action_ledger");
  });

  test("RFC 8785 canonicalization is key-order independent and preview uses dryRun=true", async () => {
    await fresh();
    assert.equal(canonicalizeRfc8785({ b: 1, a: { d: true, c: "x" } }), '{"a":{"c":"x","d":true},"b":1}');
    const gov = makeGov();
    mock.defaultDecision = "require_approval";
    const previewRes = await gov.preview("cm.product.create", productParams(), agent);
    assert.equal(previewRes.decision, "needs_approval");
    assert.equal(previewRes.level, 1);
    assert.equal(mock.proposals.length, 0, "preview writes nothing");
  });
});
