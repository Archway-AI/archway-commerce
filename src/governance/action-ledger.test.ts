import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq } from "drizzle-orm";
import { testDatabase } from "../checkout/test-support.ts";
import { govOutcomeOutbox, govReceipts, govRequests, orderPaymentSchedules, orders, orgs, shippingLabels, shops } from "../db/schema.ts";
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
import { standaloneGovernance } from "./standalone.ts";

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
  warrantConsumedAt?: string | null;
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

type RouteDelay = {
  match: RegExp;
  delayMs: number;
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
  acceptedSecrets: readonly string[] = [ACTIVE_SECRET, PREVIOUS_SECRET];
  defaultDecision: "auto" | "require_approval" | "deny" = "auto";
  warrantTtlMs = 5 * 60_000;
  clock = () => new Date("2027-01-02T12:00:00Z");
  force: ForcedResponse | null = null;
  routeDelays: RouteDelay[] = [];
  tamperWarrant: ((warrant: string, claims: WarrantClaims) => string) | null = null;
  tamperPayloadSha256: string | null = null;
  omitWarrant = false;

  readonly actions = new Map<string, MockActionState>();
  readonly proposals: RecordedProposal[] = [];
  readonly completions: RecordedCompletion[] = [];
  readonly delayedOutcomes: RecordedCompletion[] = [];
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
    this.acceptedSecrets = [ACTIVE_SECRET, PREVIOUS_SECRET];
    this.defaultDecision = "auto";
    this.warrantTtlMs = 5 * 60_000;
    this.force = null;
    this.routeDelays = [];
    this.tamperWarrant = null;
    this.tamperPayloadSha256 = null;
    this.omitWarrant = false;
    this.actions.clear();
    this.proposals.length = 0;
    this.completions.length = 0;
    this.delayedOutcomes.length = 0;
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
    record.warrantConsumedAt = null;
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
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(status, { "content-type": "application/json", "x-archway-version": "2026-12-12" });
    res.end(JSON.stringify(body));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, this.url);
    const routeKey = `${req.method ?? "GET"} ${parsedUrl.pathname}${parsedUrl.search}`;

    for (const rule of this.routeDelays) {
      if (rule.match.test(routeKey)) {
        await delay(rule.delayMs);
        if (req.destroyed || res.destroyed) return;
      }
    }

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
        warrantConsumedAt: null,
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
        ...(record.status === "approved" && record.warrant && !record.warrantConsumedAt && !this.omitWarrant ? { warrant: record.warrant } : {}),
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
      if (record.warrantConsumedAt || record.status === "succeeded" || record.status === "failed" || record.status === "outcome_unknown") {
        this.sendJson(res, 409, { code: "warrant_already_consumed", message: "Warrant already consumed" });
        return;
      }
      if (record.status !== "approved") {
        this.sendJson(res, 409, { code: "action_not_executable", message: `Action is ${record.status}` });
        return;
      }
      const verified = verifyWarrantToken(body.warrant, this.acceptedSecrets, {
        now: this.clock(),
        expectedOrgId: record.orgId,
        expectedActionId: record.id,
        expectedAgentId: record.agentId,
        expectedAction: record.action,
        expectedPayloadSha256: record.payloadSha256,
      });
      if (!verified.ok) {
        this.sendJson(res, 403, { code: verified.reason, message: `Invalid warrant: ${verified.reason}` });
        return;
      }
      if (body.outcome !== "succeeded" && body.outcome !== "failed" && body.outcome !== "unknown") {
        this.sendJson(res, 400, { code: "validation_error", message: "Invalid outcome" });
        return;
      }
      this.completions.push({ actionId, body });
      record.warrantConsumedAt = this.clock().toISOString();
      record.warrant = undefined;
      record.status = body.outcome === "succeeded" ? "succeeded" : body.outcome === "failed" ? "failed" : "outcome_unknown";
      this.sendJson(res, 200, { action: record, receipt: { id: `rcpt_${++this.seq}` } });
      return;
    }

    const outcomeMatch = /^\/v1\/actions\/([^/]+)\/outcome$/.exec(parsedUrl.pathname);
    if (req.method === "POST" && outcomeMatch) {
      const actionId = decodeURIComponent(outcomeMatch[1]!);
      const record = this.actions.get(actionId);
      if (!record) {
        this.sendJson(res, 404, { code: "action_not_found", message: "Action not found" });
        return;
      }
      const body = JSON.parse(await text(req)) as Record<string, unknown>;
      if (body.status !== "succeeded" && body.status !== "failed" && body.status !== "unknown") {
        this.sendJson(res, 400, { code: "validation_error", message: "Invalid outcome status" });
        return;
      }
      this.delayedOutcomes.push({ actionId, body });
      record.warrant = undefined;
      if (body.status === "succeeded" || body.status === "failed") {
        record.status = body.status;
      } else {
        record.status = "outcome_unknown";
      }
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
      if (executorMode === "unknown") throw Object.assign(new Error("provider timed out"), { outcomeUnknown: true });
      if (executorMode === "fail") throw new Error("provider rejected");
      return { status: 200, body: { refundId: "re_456", status: "succeeded" } };
    },
    "cm.gift_card.issue": async () => {
      ran.push("cm.gift_card.issue");
      return { status: 201, body: { id: "gc_123" } };
    },
    "cm.order.mark_as_paid": async () => {
      ran.push("cm.order.mark_as_paid");
      return { status: 200, body: { paid: true } };
    },
    "cm.order.collect_balance": async () => {
      ran.push("cm.order.collect_balance");
      return { status: 200, body: { collected: true } };
    },
    "cm.shipping_label.record_adjustment": async () => {
      ran.push("cm.shipping_label.record_adjustment");
      return { status: 201, body: { adjusted: true } };
    },
    "cm.payment.reconciliation_resolve": async () => {
      ran.push("cm.payment.reconciliation_resolve");
      return { status: 200, body: { resolved: true } };
    },
    "cm.backup.create": async () => {
      ran.push("cm.backup.create");
      return { status: 201, body: { id: "bak_1" } };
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

    // 5. Wrong agentId bound in warrant
    mock.tamperWarrant = (_token, claims) => signWarrantToken({ ...claims, agentId: "agt_other_agent" }, ACTIVE_SECRET);
    await assert.rejects(
      governed(runtime(gov), { action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "agent_id_mismatch",
    );

    // 6. Missing warrant when warrantSecret is configured
    mock.tamperWarrant = null;
    mock.omitWarrant = true;
    await assert.rejects(
      governed(runtime(gov), { action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "missing_warrant",
    );

    // 7. Action payloadSha256 mismatch on response envelope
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
    assert.equal(denials.length, 7);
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

    await assert.rejects(
      gov.decide(orgId, asked.request.id, owner, "approve"),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "decided_in_action_ledger",
    );

    assert.equal((await gov.get(orgId, asked.request.id)).status, "pending");

    mock.approveInCockpit(asked.request.baseRequestId!, { approverUserId: "usr_mike", secret: PREVIOUS_SECRET });

    const polled = await gov.get(orgId, asked.request.id);
    assert.equal(polled.status, "approved");
    assert.equal(polled.approverId, "usr_mike");

    const executed = await runApproved(rt, orgId, asked.request.id, owner);
    assert.equal(executed.kind, "executed");
    assert.deepEqual(ran, ["cm.product.create"]);
    assert.equal(mock.completions.length, 1);
    assert.equal(mock.completions[0]!.body.outcome, "succeeded");
    assert.equal(mock.actions.get(asked.request.baseRequestId!)?.status, "succeeded");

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

    mock.force = null;
    clock = new Date(clock.getTime() + 60_000);
    const restartedGov = makeGov();
    const delivered = await restartedGov.deliverOutcomes!({ orgId });
    assert.deepEqual(delivered, { claimed: 1, delivered: 1, retrying: 0, refused: 0 });
    assert.equal(mock.completions.length, 1);
    assert.equal(mock.completions[0]!.body.outcome, "succeeded");

    const [afterRow] = await t.db.select().from(govOutcomeOutbox).where(eq(govOutcomeOutbox.orgId, orgId));
    assert.equal(afterRow.state, "delivered");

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

  test("(i) approved response without war_v1 warrant fails closed even when ACTION_LEDGER_WARRANT_SECRET is omitted", async () => {
    await fresh();
    const noSecretGov = makeGov({ warrantSecret: undefined, warrantPreviousSecrets: undefined });
    mock.omitWarrant = true;

    await assert.rejects(
      governed(runtime(noSecretGov), { action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "missing_warrant",
    );
    assert.deepEqual(ran, []);

    mock.omitWarrant = false;
    const ok = await governed(runtime(noSecretGov), { action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() });
    assert.equal(ok.kind, "executed");
    assert.equal(mock.completions.length, 1);
  });

  test("(j) switching from standalone refuses unclaimed standalone approvals while preserving completed replays", async () => {
    await fresh();
    const standalone = standaloneGovernance(t.db, { now: () => clock });
    const kUnclaimed = key();
    const paramsUnclaimed = productParams();
    const standaloneApproved = await standalone.submit({
      action: "cm.product.create",
      params: paramsUnclaimed,
      actor: agent,
      idempotencyKey: kUnclaimed,
    });
    assert.equal(standaloneApproved.status, "approved");

    const kDone = key();
    const paramsDone = productParams();
    const standaloneExecuted = await governed(runtime(standalone), {
      action: "cm.product.create",
      params: paramsDone,
      actor: agent,
      idempotencyKey: kDone,
    });
    assert.equal(standaloneExecuted.kind, "executed");
    assert.equal(ran.length, 1);

    const gov = makeGov();
    await assert.rejects(
      governed(runtime(gov), { action: "cm.product.create", params: paramsUnclaimed, actor: agent, idempotencyKey: kUnclaimed }),
      (e: unknown) => e instanceof GovernanceError && e.status === 409 && e.code === "not_authorized_by_action_ledger",
    );
    await assert.rejects(
      runApproved(runtime(gov), orgId, standaloneApproved.id, owner),
      (e: unknown) => e instanceof GovernanceError && e.status === 409 && e.code === "not_authorized_by_action_ledger",
    );
    assert.equal(ran.length, 1, "unclaimed standalone approval never executes in action_ledger mode");

    const replayed = await governed(runtime(gov), {
      action: "cm.product.create",
      params: paramsDone,
      actor: agent,
      idempotencyKey: kDone,
    });
    assert.equal(replayed.kind, "executed");
    assert.equal(ran.length, 1, "completed replay returns stored result without re-running");
    assert.equal(mock.proposals.length, 0);
  });

  test("(k) stored approved requests revalidate warrant expiry on runApproved() and submit() replay before execution", async () => {
    await fresh();
    mock.defaultDecision = "require_approval";
    const gov = makeGov();
    const rt = runtime(gov);

    const k1 = key();
    const p1 = productParams();
    const asked = await governed(rt, { action: "cm.product.create", params: p1, actor: agent, idempotencyKey: k1 });
    assert.equal(asked.kind, "pending");
    mock.approveInCockpit(asked.request.baseRequestId!, { approverUserId: "usr_mike" });
    assert.equal((await gov.get(orgId, asked.request.id)).status, "approved");

    // Advance past warrant TTL while Action Ledger record status is still "approved"
    clock = new Date(clock.getTime() + mock.warrantTtlMs + 5_000);
    await assert.rejects(
      runApproved(rt, orgId, asked.request.id, owner),
      (e: unknown) => e instanceof GovernanceError && e.status === 409 && e.code === "not_approved",
    );
    assert.deepEqual(ran, []);
    assert.equal((await gov.get(orgId, asked.request.id)).status, "expired");

    // Also verify submit() replay after restart does not execute an expired unclaimed approval
    mock.defaultDecision = "auto";
    const k2 = key();
    const p2 = productParams();
    const preApproved = await gov.submit({ action: "cm.product.create", params: p2, actor: agent, idempotencyKey: k2 });
    assert.equal(preApproved.status, "approved");

    clock = new Date(clock.getTime() + mock.warrantTtlMs + 5_000);
    const restarted = makeGov();
    const replayed = await governed(runtime(restarted), { action: "cm.product.create", params: p2, actor: agent, idempotencyKey: k2 });
    assert.equal(replayed.kind, "ended");
    assert.equal(replayed.request.status, "expired");
    assert.deepEqual(ran, []);

    // Also verify remote revocation/denial blocks execution even while cached warrant is unexpired
    mock.defaultDecision = "auto";
    const k3 = key();
    const p3 = productParams();
    const liveApproved = await gov.submit({ action: "cm.product.create", params: p3, actor: agent, idempotencyKey: k3 });
    assert.equal(liveApproved.status, "approved");
    mock.declineInCockpit(liveApproved.baseRequestId!, "wrong_judgment", "Revoked before execution");
    await assert.rejects(
      runApproved(rt, orgId, liveApproved.id, owner),
      (e: unknown) => e instanceof GovernanceError && e.status === 409 && e.code === "not_approved",
    );
    assert.equal((await gov.get(orgId, liveApproved.id)).status, "rejected");
    assert.deepEqual(ran, []);
  });

  test("(l) money actions populate trusted amountCents/currency across plan, string, and schedule state, and fail closed when unresolvable", async () => {
    await fresh();
    const orderId = randomUUID();
    const scheduleId = randomUUID();
    const labelId = randomUUID();
    await t.db.insert(shops).values({ orgId, name: "North Shop", currency: "CAD", storefrontTokenSha256: "a".repeat(64) });
    await t.db.insert(orders).values({
      orgId,
      id: orderId,
      legacyId: 1000000000001001n,
      number: 1001,
      currency: "CAD",
      subtotalMinor: 12500n,
      totalMinor: 12500n,
      stripeAmountTotalMinor: 12500n,
      stripeCheckoutSessionId: `cs_test_${orderId.slice(0, 8)}`,
      financialStatus: "pending",
      placedAt: clock,
    });
    await t.db.insert(orderPaymentSchedules).values({
      orgId,
      id: scheduleId,
      orderId,
      amountMinor: 12500n,
      currency: "CAD",
      status: "pending",
    });
    await t.db.insert(shippingLabels).values({
      orgId,
      id: labelId,
      orderId,
      direction: "outbound",
      reference: `out:${orderId}:1`,
      provider: "easypost",
      status: "purchased",
      currency: "CAD",
    });

    const gov = makeGov();
    const rt = runtime(gov);

    // 1. cm.gift_card.issue reads params.plan.{initialMinor, currency}
    const gc = await governed(rt, {
      action: "cm.gift_card.issue",
      params: { plan: { initialMinor: 5000, currency: "usd", note: "VIP" } },
      actor: owner,
      idempotencyKey: key(),
    });
    assert.equal(gc.kind, "executed");

    // 2. cm.order.mark_as_paid reads decimal-string amountMinor + order currency
    const markPaid = await governed(rt, {
      action: "cm.order.mark_as_paid",
      params: { id: orderId, amountMinor: "7500" },
      actor: owner,
      idempotencyKey: key(),
    });
    assert.equal(markPaid.kind, "executed");

    // 3. cm.order.collect_balance resolves schedule amountMinor + currency from DB
    const collect = await governed(rt, {
      action: "cm.order.collect_balance",
      params: { idOrNumber: orderId, scheduleId },
      actor: owner,
      idempotencyKey: key(),
    });
    assert.equal(collect.kind, "executed");

    // 4. cm.shipping_label.record_adjustment derives amount from body.amount and label currency, ignoring spoofed amountMinor/currency
    const adjust = await governed(rt, {
      action: "cm.shipping_label.record_adjustment",
      params: { id: labelId, body: { amount: "10000.00", amountMinor: 1, currency: "USD" } },
      actor: owner,
      idempotencyKey: key(),
    });
    assert.equal(adjust.kind, "executed");

    assert.equal(mock.proposals.length, 4);
    assert.deepEqual([mock.proposals[0]!.body.amountCents, mock.proposals[0]!.body.currency], [5000, "USD"]);
    assert.deepEqual([mock.proposals[1]!.body.amountCents, mock.proposals[1]!.body.currency], [7500, "CAD"]);
    assert.deepEqual([mock.proposals[2]!.body.amountCents, mock.proposals[2]!.body.currency], [12500, "CAD"]);
    assert.deepEqual([mock.proposals[3]!.body.amountCents, mock.proposals[3]!.body.currency], [1000000, "CAD"]);

    // 5. cm.order.collect_balance without an explicit bound scheduleId fails closed (prevents schedule substitution)
    const unboundCollect = { idOrNumber: orderId };
    const unboundPreview = await gov.preview("cm.order.collect_balance", unboundCollect, owner);
    assert.deepEqual([unboundPreview.decision, unboundPreview.code], ["deny", "money_amount_unavailable"]);
    await assert.rejects(
      governed(rt, { action: "cm.order.collect_balance", params: unboundCollect, actor: owner, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "money_amount_unavailable",
    );

    // 6. Unresolvable money action fails closed before contacting Action Ledger
    const unresolvedParams = { operationId: "op_missing", resolution: "confirm", reason: "verified" };
    const previewRes = await gov.preview("cm.payment.reconciliation_resolve", unresolvedParams, owner);
    assert.deepEqual([previewRes.decision, previewRes.code], ["deny", "money_amount_unavailable"]);
    await assert.rejects(
      governed(rt, { action: "cm.payment.reconciliation_resolve", params: unresolvedParams, actor: owner, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "money_amount_unavailable",
    );
    assert.equal(mock.proposals.length, 4, "Action Ledger was not called for unbound or unresolvable money actions");
  });

  test("(q) preview() honors never-throws contract when money-impact DB lookup fails", async () => {
    await fresh();
    const brokenDb = {
      select() {
        throw new Error("simulated database connection failure");
      },
    } as unknown as typeof t.db;
    const govWithBrokenDb = actionLedgerGovernance(
      brokenDb,
      { url: mock.url, apiKey: API_KEY, warrantSecret: ACTIVE_SECRET, timeoutMs: 1_000 },
      { now: () => clock },
    );
    const decision = await govWithBrokenDb.preview("cm.order.mark_as_paid", { id: randomUUID(), amountMinor: "1000" }, owner);
    assert.equal(decision.decision, "deny");
    assert.equal(decision.code, "decider_unavailable");
    assert.equal(decision.movesMoney, true);
  });

  test("(m) owner-only actions refuse agent requesters up front (403 owner_only) while permitting shop owner keys", async () => {
    await fresh();
    const gov = makeGov();
    const rt = runtime(gov);

    const previewAgent = await gov.preview("cm.backup.create", {}, agent);
    assert.deepEqual([previewAgent.decision, previewAgent.code], ["deny", "owner_only"]);
    await assert.rejects(
      governed(rt, { action: "cm.backup.create", params: {}, actor: agent, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "owner_only",
    );
    assert.equal(mock.proposals.length, 0, "agent owner-only request never strands a Cockpit approval");

    const ownerOut = await governed(rt, { action: "cm.backup.create", params: {}, actor: owner, idempotencyKey: key() });
    assert.equal(ownerOut.kind, "executed");
    assert.deepEqual(ran, ["cm.backup.create"]);
  });

  test("(n) unknown-to-final outcome reconciles across restart via POST /v1/actions/:id/outcome after single-use warrant consumption", async () => {
    await fresh();
    const gov = makeGov();
    const k = key();
    const refundParams = { orderId: "ord_resumable", amountMinor: 1500, currency: "USD" };

    // First run times out at provider -> consumes single-use war_v1 with outcome=unknown
    executorMode = "unknown";
    await assert.rejects(
      governed(runtime(gov), { action: "cm.payment.refund", params: refundParams, actor: agent, idempotencyKey: k }),
      /provider timed out/,
    );
    assert.equal(mock.completions.length, 1);
    assert.equal(mock.completions[0]!.body.outcome, "unknown");
    const actionId = mock.completions[0]!.actionId;
    assert.ok(mock.actions.get(actionId)?.warrantConsumedAt, "single-use warrant was consumed by unknown report");

    // Reusing the consumed warrant on /complete is rejected 409 by the strict mock contract
    const reuseRes = await fetch(`${mock.url}/v1/actions/${encodeURIComponent(actionId)}/complete`, {
      method: "POST",
      headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ warrant: mock.completions[0]!.body.warrant, outcome: "succeeded" }),
    });
    assert.equal(reuseRes.status, 409);

    // Process restarts (fresh adapter, empty cache), provider now succeeds on resumed Idempotency-Key retry
    executorMode = "ok";
    const restarted = makeGov();
    const resumed = await governed(runtime(restarted), {
      action: "cm.payment.refund",
      params: refundParams,
      actor: agent,
      idempotencyKey: k,
    });
    assert.equal(resumed.kind, "executed");
    assert.equal(resumed.request.status, "executed");
    assert.equal(mock.delayedOutcomes.length, 1);
    assert.equal(mock.delayedOutcomes[0]!.actionId, actionId);
    assert.equal(mock.delayedOutcomes[0]!.body.status, "succeeded");
    assert.equal(mock.delayedOutcomes[0]!.body.providerRef, "re_456");
    assert.equal(mock.actions.get(actionId)?.status, "succeeded");

    const [outboxRow] = await t.db.select().from(govOutcomeOutbox).where(eq(govOutcomeOutbox.orgId, orgId));
    assert.equal(outboxRow.state, "delivered");
  });

  test("(o) expired-warrant outcome delivery recovers across restart via POST /v1/actions/:id/outcome instead of refusing", async () => {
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

    // Outage lasts past the warrant's expiry and Commerce restarts with an empty cache
    mock.force = null;
    clock = new Date(clock.getTime() + mock.warrantTtlMs + 60_000);
    const restarted = makeGov();
    const delivered = await restarted.deliverOutcomes!({ orgId });
    assert.deepEqual(delivered, { claimed: 1, delivered: 1, retrying: 0, refused: 0 });
    assert.equal(mock.completions.length, 0);
    assert.equal(mock.delayedOutcomes.length, 1);
    assert.equal(mock.delayedOutcomes[0]!.actionId, out.request.baseRequestId);
    assert.equal(mock.delayedOutcomes[0]!.body.status, "succeeded");
    assert.equal(mock.actions.get(out.request.baseRequestId!)?.status, "succeeded");

    const [outboxRow] = await t.db.select().from(govOutcomeOutbox).where(eq(govOutcomeOutbox.orgId, orgId));
    assert.equal(outboxRow.state, "delivered");
  });

  test("(p) cold-cache send enforces a single shared timeoutMs deadline across GET and POST", async () => {
    await fresh();
    const gov = makeGov({ timeoutMs: 1_000 });
    mock.force = { match: /\/complete$/, status: 503, body: { code: "unavailable" } };

    const out = await governed(runtime(gov), {
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    assert.equal(out.kind, "executed");

    // Cold-cache restart with 180ms total budget; each leg takes 120ms (<180ms), combined 240ms (>180ms)
    mock.force = null;
    mock.routeDelays = [
      { match: /^GET \/v1\/actions\/[^/]+$/, delayMs: 120 },
      { match: /^POST \/v1\/actions\/[^/]+\/complete$/, delayMs: 120 },
    ];
    clock = new Date(clock.getTime() + 60_000);
    const tightGov = makeGov({ timeoutMs: 180 });
    const timedOut = await tightGov.deliverOutcomes!({ orgId });
    assert.deepEqual(timedOut, { claimed: 1, delivered: 0, retrying: 1, refused: 0 });
    assert.equal(mock.completions.length, 0);
  });

  test("(r) concurrent refresh never overwrites a claimed in-flight execution as expired or rejected", async () => {
    await fresh();
    const gov = makeGov();

    // Case 1: remote action expires while a concurrent caller claims the approved request during GET
    const req1 = await gov.submit({ action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() });
    assert.equal(req1.status, "approved");
    mock.actions.get(req1.baseRequestId!)!.status = "expired";
    mock.routeDelays = [{ match: new RegExp(`^GET /v1/actions/${req1.baseRequestId!}$`), delayMs: 80 }];
    const getPromise1 = gov.get(orgId, req1.id);
    await delay(20);
    await t.db.update(govRequests).set({ claimedAt: clock }).where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, req1.id)));
    const after1 = await getPromise1;
    assert.equal(after1.status, "approved", "claimed execution is not overwritten as expired");
    assert.ok(after1.claimedAt);

    // Case 2: remote action is denied while a concurrent caller claims the approved request during GET
    const req2 = await gov.submit({ action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() });
    assert.equal(req2.status, "approved");
    mock.declineInCockpit(req2.baseRequestId!, "wrong_judgment", "Late decline");
    mock.routeDelays = [{ match: new RegExp(`^GET /v1/actions/${req2.baseRequestId!}$`), delayMs: 80 }];
    const getPromise2 = gov.get(orgId, req2.id);
    await delay(20);
    await t.db.update(govRequests).set({ claimedAt: clock }).where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, req2.id)));
    const after2 = await getPromise2;
    assert.equal(after2.status, "approved", "claimed execution is not overwritten as rejected");
    assert.ok(after2.claimedAt);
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
