import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { text } from "node:stream/consumers";
import { after, before, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { and, eq, sql } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { testDatabase } from "../checkout/test-support.ts";
import {
  customers,
  govOutcomeOutbox,
  govReceipts,
  govRequests,
  orderPaymentSchedules,
  orders,
  orgs,
  paymentAccounts,
  paymentMerchantAccounts,
  paymentSnapshots,
  providerOperations,
  refunds,
  shippingLabels,
  shops,
  subscriptionBillingAttempts,
  subscriptionContracts,
  subscriptionCycleCharges,
} from "../db/schema.ts";
import { billCycle, findStripeInvoiceTarget } from "../subscriptions/cycle-charges.ts";
import { claimMitCycle } from "../subscriptions/mit-scheduler.ts";
import { baseGovernance } from "./base.ts";
import { paramsDigest } from "./canonical.ts";
import {
  actionLedgerGovernance,
  actionPayloadDigest,
  buildActionLedgerProposal,
  canonicalizeRfc8785,
  parseActionLedgerRef,
  parsePreviousWarrantSecrets,
  remoteIdempotencyKey,
  signWarrantToken,
  verifyWarrantToken,
} from "./action-ledger.ts";
import type { WarrantClaims } from "./action-ledger.ts";
import { insertRequest, STALE_CLAIM_MS } from "./ledger.ts";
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
  actionOrgId = LEDGER_ORG_ID;
  actionAgentId = LEDGER_AGENT_ID;
  warrantKid: string | undefined = undefined;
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
    this.actionOrgId = LEDGER_ORG_ID;
    this.actionAgentId = LEDGER_AGENT_ID;
    this.warrantKid = undefined;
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
      ...(this.warrantKid !== undefined ? { kid: this.warrantKid } : {}),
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
        orgId: this.actionOrgId,
        agentId: this.actionAgentId,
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
  const ledgerIdOf = (ref: string | null | undefined): string => {
    const parsed = parseActionLedgerRef(ref);
    assert.ok(parsed, `expected Action Ledger ref, got ${String(ref)}`);
    return parsed.actionId;
  };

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
    "cm.gift_card.import": async () => {
      ran.push("cm.gift_card.import");
      return { status: 200, body: { imported: true } };
    },
    "cm.subscription.billing_attempt_create": async () => {
      ran.push("cm.subscription.billing_attempt_create");
      return { status: 200, body: { billed: true } };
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
    assert.ok(ledgerIdOf(out.request.baseRequestId).startsWith("act_"));

    assert.equal(mock.proposals.length, 1);
    const sent = mock.proposals[0]!;
    assert.equal(sent.idempotencyKey, remoteIdempotencyKey(orgId, k));
    assert.equal(sent.body.action, "cm.payment.refund");
    assert.equal(sent.body.target, "order:ord_99");
    assert.equal(sent.body.risk, "high");
    assert.equal(sent.body.amountCents, 2500);
    assert.equal(sent.body.currency, "USD");
    assert.match(String(sent.body.summary), /Support Bot requested cm\.payment\.refund on order:ord_99/);

    assert.equal(mock.completions.length, 1);
    const done = mock.completions[0]!;
    assert.equal(done.actionId, ledgerIdOf(out.request.baseRequestId));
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

    mock.approveInCockpit(ledgerIdOf(asked.request.baseRequestId), { approverUserId: "usr_mike", secret: PREVIOUS_SECRET });

    const polled = await gov.get(orgId, asked.request.id);
    assert.equal(polled.status, "approved");
    assert.equal(polled.approverId, "usr_mike");

    const executed = await runApproved(rt, orgId, asked.request.id, owner);
    assert.equal(executed.kind, "executed");
    assert.deepEqual(ran, ["cm.product.create"]);
    assert.equal(mock.completions.length, 1);
    assert.equal(mock.completions[0]!.body.outcome, "succeeded");
    assert.equal(mock.actions.get(ledgerIdOf(asked.request.baseRequestId))?.status, "succeeded");

    const second = await governed(rt, {
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    assert.equal(second.kind, "pending");
    mock.declineInCockpit(ledgerIdOf(second.request.baseRequestId), "wrong_judgment", "Do not publish yet");
    const rejected = await gov.get(orgId, second.request.id);
    assert.equal(rejected.status, "rejected");
    assert.match(rejected.decisionNote ?? "", /wrong_judgment/);

    const third = await governed(rt, {
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    mock.actions.get(ledgerIdOf(third.request.baseRequestId))!.status = "expired";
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
    assert.equal(mock.actions.get(ledgerIdOf(row.baseRequestId))?.status, "outcome_unknown");
  });

  test("(h) runtime env boot validation enforces required vars, warrant secret default, production guard, JSON/CSV rotation secrets, identity pins, and standalone default", () => {
    assert.equal(governanceFromEnv({}, t.db).mode, "standalone");
    assert.equal(governanceFromEnv({ ARCHWAY_GOVERNANCE: "standalone" }, t.db).mode, "standalone");
    assert.throws(() => governanceFromEnv({ ARCHWAY_GOVERNANCE: "unknown_mode" }, t.db), /standalone, base, or action_ledger/);
    assert.throws(
      () => governanceFromEnv({ ARCHWAY_GOVERNANCE: "action_ledger" }, t.db),
      /ACTION_LEDGER_URL and ACTION_LEDGER_API_KEY/,
    );
    assert.throws(
      () => governanceFromEnv({ ARCHWAY_GOVERNANCE: "action_ledger", ACTION_LEDGER_URL: "ftp://bad.example", ACTION_LEDGER_API_KEY: API_KEY, ACTION_LEDGER_WARRANT_SECRET: ACTIVE_SECRET }, t.db),
      /http or https/,
    );
    // Omitting ACTION_LEDGER_WARRANT_SECRET must fail closed unless explicit non-production opt-in is set
    assert.throws(
      () => governanceFromEnv({ ARCHWAY_GOVERNANCE: "action_ledger", ACTION_LEDGER_URL: "https://ledger.example.com", ACTION_LEDGER_API_KEY: API_KEY }, t.db),
      /ACTION_LEDGER_WARRANT_SECRET is required/,
    );
    // Explicit opt-in is forbidden in production
    assert.throws(
      () =>
        governanceFromEnv(
          {
            NODE_ENV: "production",
            ARCHWAY_GOVERNANCE: "action_ledger",
            ACTION_LEDGER_URL: "https://ledger.example.com",
            ACTION_LEDGER_API_KEY: API_KEY,
            ACTION_LEDGER_ALLOW_UNVERIFIED_WARRANTS: "1",
          },
          t.db,
        ),
      /forbidden in production/,
    );
    // Explicit opt-in works outside production
    assert.equal(
      governanceFromEnv(
        {
          NODE_ENV: "test",
          ARCHWAY_GOVERNANCE: "action_ledger",
          ACTION_LEDGER_URL: "https://ledger.example.com",
          ACTION_LEDGER_API_KEY: API_KEY,
          ACTION_LEDGER_ALLOW_UNVERIFIED_WARRANTS: "1",
        },
        t.db,
      ).mode,
      "action_ledger",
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
            ACTION_LEDGER_WARRANT_SECRET: ACTIVE_SECRET,
            ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS: "[not-valid-json",
          },
          t.db,
        ),
      /valid JSON array/,
    );
    assert.throws(
      () =>
        governanceFromEnv(
          {
            ARCHWAY_GOVERNANCE: "action_ledger",
            ACTION_LEDGER_URL: "https://ledger.example.com",
            ACTION_LEDGER_API_KEY: API_KEY,
            ACTION_LEDGER_WARRANT_SECRET: ACTIVE_SECRET,
            ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS: "[123]",
          },
          t.db,
        ),
      /non-empty strings/,
    );
    assert.throws(
      () =>
        governanceFromEnv(
          {
            ARCHWAY_GOVERNANCE: "action_ledger",
            ACTION_LEDGER_URL: "https://ledger.example.com",
            ACTION_LEDGER_API_KEY: API_KEY,
            ACTION_LEDGER_WARRANT_SECRET: ACTIVE_SECRET,
            ACTION_LEDGER_COMMERCE_ORG_ID: "not-a-uuid",
          },
          t.db,
        ),
      /valid shop UUID/,
    );
    assert.throws(
      () =>
        governanceFromEnv(
          {
            ARCHWAY_GOVERNANCE: "action_ledger",
            ACTION_LEDGER_URL: "https://ledger.example.com",
            ACTION_LEDGER_API_KEY: API_KEY,
            ACTION_LEDGER_WARRANT_SECRET: ACTIVE_SECRET,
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
            ACTION_LEDGER_WARRANT_SECRET: ACTIVE_SECRET,
            ACTION_LEDGER_TIMEOUT_MS: "50",
          },
          t.db,
        ),
      /ACTION_LEDGER_TIMEOUT_MS/,
    );

    const commaSecret = "prev-secret,with,commas-0123456789abcdef";
    assert.deepEqual(parsePreviousWarrantSecrets(JSON.stringify([commaSecret, PREVIOUS_SECRET])), [commaSecret, PREVIOUS_SECRET]);
    assert.deepEqual(parsePreviousWarrantSecrets(` ${PREVIOUS_SECRET} , `), [PREVIOUS_SECRET]);

    const configured = governanceFromEnv(
      {
        ARCHWAY_GOVERNANCE: "action_ledger",
        ACTION_LEDGER_URL: "https://ledger.example.com",
        ACTION_LEDGER_API_KEY: API_KEY,
        ACTION_LEDGER_WARRANT_SECRET: ACTIVE_SECRET,
        ACTION_LEDGER_WARRANT_PREVIOUS_SECRETS: JSON.stringify([commaSecret, PREVIOUS_SECRET]),
        ACTION_LEDGER_ORG_ID: LEDGER_ORG_ID,
        ACTION_LEDGER_AGENT_ID: LEDGER_AGENT_ID,
        ACTION_LEDGER_COMMERCE_ORG_ID: randomUUID(),
        ACTION_LEDGER_TIMEOUT_MS: "4000",
      },
      t.db,
    );
    assert.equal(configured.mode, "action_ledger");
  });

  test("(i) omitting warrantSecret throws without allowUnverifiedWarrants, and explicit opt-in still fails closed on missing warrant", async () => {
    await fresh();
    assert.throws(
      () => makeGov({ warrantSecret: undefined, warrantPreviousSecrets: undefined }),
      /ACTION_LEDGER_WARRANT_SECRET is required/,
    );
    const noSecretGov = makeGov({ warrantSecret: undefined, warrantPreviousSecrets: undefined, allowUnverifiedWarrants: true });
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
    mock.approveInCockpit(ledgerIdOf(asked.request.baseRequestId), { approverUserId: "usr_mike" });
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
    mock.declineInCockpit(ledgerIdOf(liveApproved.baseRequestId), "wrong_judgment", "Revoked before execution");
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
    const customerId = randomUUID();
    const contractId = randomUUID();
    const snapshotId = randomUUID();
    const cycleChargeId = randomUUID();
    const refundId = randomUUID();
    const accountId = randomUUID();
    const merchantAccountId = randomUUID();
    const bareAuthKey = `order:${orderId}:${randomUUID()}:8850`;
    await t.db.insert(shops).values({ orgId, name: "North Shop", currency: "CAD", storefrontTokenSha256: "a".repeat(64) });
    await t.db.insert(customers).values({
      orgId,
      id: customerId,
      legacyId: 2000000000001001n,
      email: "buyer@example.com",
    });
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
    await t.db.insert(paymentAccounts).values({
      orgId,
      id: accountId,
      paymentProvider: "braintree",
      merchantRef: "bt_merch_1",
      live: false,
    });
    await t.db.insert(paymentMerchantAccounts).values({
      orgId,
      id: merchantAccountId,
      paymentProvider: "braintree",
      providerAccountId: accountId,
      externalRef: "bt_sub_1",
      currency: "CAD",
    });
    await t.db.insert(subscriptionContracts).values({
      orgId,
      id: contractId,
      legacyId: 3000000000001001n,
      customerId,
      status: "cancelled",
      billingEngine: "archway_mit",
      billingRevision: 1,
      paymentProvider: "braintree",
      providerAccountId: accountId,
      merchantAccountId,
      providerCustomerId: "bt_cust_1",
      providerPaymentMethodId: "bt_pm_1",
      currency: "CAD",
      billingInterval: "MONTH",
      billingIntervalCount: 1,
      deliveryInterval: "MONTH",
      deliveryIntervalCount: 1,
      deliveryPriceMinor: 500n,
      lines: [
        {
          variantId: randomUUID(),
          productId: randomUUID(),
          productTitle: "Beans",
          variantTitle: "1kg",
          sku: "BEANS-1KG",
          quantity: 2,
          unitMinor: "1800",
          requiresShipping: true,
          attributes: [],
          sellingPlanId: randomUUID(),
          sellingPlanName: "Monthly",
        },
      ],
    });
    await t.db.insert(paymentSnapshots).values({
      orgId,
      id: snapshotId,
      currency: "CAD",
      money: { contractId, cycleIndex: 0, subtotalMinor: "10000", discountMinor: "0", shippingMinor: "0", totalMinor: "11000" },
      lines: [],
      tax: { provider: "stripe_tax", expiresAt: new Date(clock.getTime() + 60_000).toISOString(), taxMinor: "1000" },
    });
    await t.db.insert(subscriptionCycleCharges).values({
      orgId,
      id: cycleChargeId,
      contractId,
      cycleIndex: 0,
      billingEngine: "archway_mit",
      billingRevision: 1,
      idempotencyKey: "sub_k_0",
      snapshotId,
    });
    await t.db.insert(refunds).values({
      orgId,
      id: refundId,
      orderId,
      amountMinor: 3300n,
      status: "pending",
    });
    await t.db.insert(providerOperations).values({
      orgId,
      paymentProvider: "braintree",
      providerAccountId: accountId,
      merchantAccountId,
      operationKey: bareAuthKey,
      operation: "capture",
      requestDigest: "non_hex_digest",
      state: "unknown",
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

    // 5. cm.gift_card.import resolves initialValueMinor and currency from body.data
    const gcImport = await governed(rt, {
      action: "cm.gift_card.import",
      params: { body: { kind: "giftCard", sourceId: "gc_ext_1", data: { initialValueMinor: 5000, balanceMinor: 4200, currency: "CAD" } } },
      actor: owner,
      idempotencyKey: key(),
    });
    assert.equal(gcImport.kind, "executed");

    // 6. cm.subscription.billing_attempt_create uses frozen snapshot totalMinor (including exclusive tax) when mitTarget pins snapshot/revision/total
    const mitTarget = { snapshotId, billingRevision: 1, totalMinor: "11000", currency: "CAD" };
    const subBill = await governed(rt, {
      action: "cm.subscription.billing_attempt_create",
      params: { contractId, cycleIndex: 0, idempotencyKey: "sub_k_0", mitTarget },
      actor: owner,
      idempotencyKey: key(),
    });
    assert.equal(subBill.kind, "executed");

    // 6a. Omitting mitTarget or passing a drifted revision/total fails closed, and claimMitCycle rejects a drifted revision with 409
    await assert.rejects(
      governed(rt, {
        action: "cm.subscription.billing_attempt_create",
        params: { contractId, cycleIndex: 0, idempotencyKey: "sub_k_0_unpinned" },
        actor: owner,
        idempotencyKey: key(),
      }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "money_amount_unavailable",
    );
    await assert.rejects(
      governed(rt, {
        action: "cm.subscription.billing_attempt_create",
        params: { contractId, cycleIndex: 0, idempotencyKey: "sub_k_0_stale_rev", mitTarget: { ...mitTarget, billingRevision: 2 } },
        actor: owner,
        idempotencyKey: key(),
      }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "money_amount_unavailable",
    );
    await t.db
      .update(subscriptionContracts)
      .set({
        billingRevision: 2,
        status: "active",
        paymentProvider: "braintree",
        providerAccountId: accountId,
        merchantAccountId,
        nextBillingAt: new Date(clock.getTime() - 60_000),
      })
      .where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.id, contractId)));
    await assert.rejects(
      claimMitCycle(t.db, orgId, contractId, clock, undefined, undefined, 0, undefined, mitTarget),
      (e: unknown) => e instanceof WriteError && e.status === 409,
    );

    // 6a-ii. Expired pinned tax quote fails closed with 409 instead of returning silently, while an already-paid past cycle still replays cleanly
    await t.db
      .update(subscriptionContracts)
      .set({ billingRevision: 1 })
      .where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.id, contractId)));
    const mockTax = { id: "stripe_tax" } as unknown as Parameters<typeof claimMitCycle>[4];
    await assert.rejects(
      claimMitCycle(t.db, orgId, contractId, new Date(clock.getTime() + 120_000), mockTax, undefined, 0, undefined, mitTarget),
      (e: unknown) => e instanceof WriteError && e.status === 409,
    );
    await t.db
      .update(subscriptionContracts)
      .set({ cyclesBilled: 1 })
      .where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.id, contractId)));
    await t.db
      .update(subscriptionCycleCharges)
      .set({ claimState: "paid" })
      .where(and(eq(subscriptionCycleCharges.orgId, orgId), eq(subscriptionCycleCharges.id, cycleChargeId)));
    const replayedPaid = await claimMitCycle(t.db, orgId, contractId, clock, undefined, undefined, 0, undefined, mitTarget);
    assert.equal(replayedPaid?.id, cycleChargeId, "already-paid past MIT cycle replays cleanly");
    const paidReplayGov = await governed(rt, {
      action: "cm.subscription.billing_attempt_create",
      params: { contractId, cycleIndex: 0, idempotencyKey: "sub_k_0_paid_replay" },
      actor: owner,
      idempotencyKey: key(),
    });
    assert.equal(paidReplayGov.kind, "executed", "already-paid past MIT cycle resolves frozen snapshot without mitTarget");

    // 6b. Normal Stripe renewal retry with expectedInvoiceId resolves recorded unpaid invoice amount without a pre-existing cycle claim,
    // and billCycle() refuses execution (409) if expectedInvoiceId no longer matches the contract's unpaid invoice
    const stripeAccountId = randomUUID();
    const stripeMerchantAccountId = randomUUID();
    const stripeContractId = randomUUID();
    await t.db.insert(paymentAccounts).values({
      orgId,
      id: stripeAccountId,
      paymentProvider: "stripe",
      merchantRef: "acct_stripe_retry_1",
      live: false,
    });
    await t.db.insert(paymentMerchantAccounts).values({
      orgId,
      id: stripeMerchantAccountId,
      paymentProvider: "stripe",
      providerAccountId: stripeAccountId,
      externalRef: "acct_stripe_retry_1",
      currency: "CAD",
    });
    await t.db.insert(subscriptionContracts).values({
      orgId,
      id: stripeContractId,
      legacyId: 3000000000001002n,
      customerId,
      status: "active",
      billingEngine: "stripe_billing",
      paymentProvider: "stripe",
      providerAccountId: stripeAccountId,
      merchantAccountId: stripeMerchantAccountId,
      stripeSubscriptionId: `sub_retry_${randomUUID().slice(0, 8)}`,
      currency: "CAD",
      billingInterval: "MONTH",
      billingIntervalCount: 1,
      deliveryInterval: "MONTH",
      deliveryIntervalCount: 1,
      nextBillingAt: new Date(clock.getTime() + 7 * 86_400_000),
      deliveryPriceMinor: 0n,
      lines: [],
    });
    await t.db.insert(subscriptionBillingAttempts).values({
      orgId,
      id: randomUUID(),
      contractId: stripeContractId,
      eventId: `evt_fail_${randomUUID().slice(0, 8)}`,
      stripeInvoiceId: "in_unpaid_retry_1",
      status: "failure",
      amountMinor: 4999n,
      currency: "CAD",
      attemptedAt: clock,
    });
    const [stripeContract] = await t.db
      .select()
      .from(subscriptionContracts)
      .where(and(eq(subscriptionContracts.orgId, orgId), eq(subscriptionContracts.id, stripeContractId)));
    const foundStripe = await findStripeInvoiceTarget(t.db, orgId, stripeContract!, null, clock);
    assert.deepEqual(foundStripe, {
      cycleIndex: 0,
      target: { invoiceId: "in_unpaid_retry_1", amountMinor: "4999", currency: "CAD" },
    });
    const stripeRetry = await governed(rt, {
      action: "cm.subscription.billing_attempt_create",
      params: {
        contractId: stripeContractId,
        cycleIndex: foundStripe!.cycleIndex,
        expectedInvoiceTarget: foundStripe!.target,
        idempotencyKey: "sub_retry_1",
      },
      actor: owner,
      idempotencyKey: key(),
    });
    assert.equal(stripeRetry.kind, "executed");
    // Unpinned Stripe retry (omitting expectedInvoiceTarget) fails closed
    await assert.rejects(
      governed(rt, {
        action: "cm.subscription.billing_attempt_create",
        params: { contractId: stripeContractId, cycleIndex: 0, idempotencyKey: "sub_retry_unpinned" },
        actor: owner,
        idempotencyKey: key(),
      }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "money_amount_unavailable",
    );
    // Live Stripe invoice balance increase (e.g., voided credit note) is rejected with 409 before payInvoice on both fresh pay and claimed-cycle retry
    let stripePayCalls = 0;
    const inflatedStripe = {
      retrieveInvoice: async () => ({
        id: "in_unpaid_retry_1",
        status: "open",
        billing_reason: "subscription_cycle",
        currency: "cad",
        amount_due: 10000,
        amount_remaining: 10000,
        parent: { subscription_details: { subscription: stripeContract!.stripeSubscriptionId } },
      }),
      payInvoice: async () => {
        stripePayCalls++;
        return {};
      },
    } as unknown as Parameters<typeof billCycle>[1];
    await assert.rejects(
      billCycle(t.db, inflatedStripe, orgId, {
        contractId: stripeContractId,
        idempotencyKey: "sub_retry_inflated",
        originTime: null,
        selector: { index: 0, date: null },
        expectedInvoiceTarget: foundStripe!.target,
      }, clock),
      (e: unknown) => e instanceof WriteError && e.status === 409,
    );
    await t.db.insert(subscriptionCycleCharges).values({
      orgId,
      id: randomUUID(),
      contractId: stripeContractId,
      cycleIndex: 0,
      billingEngine: "stripe_billing",
      paymentProvider: "stripe",
      providerAccountId: stripeAccountId,
      merchantAccountId: stripeMerchantAccountId,
      stripeInvoiceId: "in_unpaid_retry_1",
      providerInvoiceId: "in_unpaid_retry_1",
      idempotencyKey: "sub_claimed_retry_0",
      payErrorCode: "card_declined",
    });
    await assert.rejects(
      billCycle(t.db, inflatedStripe, orgId, {
        contractId: stripeContractId,
        idempotencyKey: "sub_claimed_retry_inflated",
        originTime: null,
        selector: { index: 0, date: null },
        expectedInvoiceTarget: foundStripe!.target,
      }, clock),
      (e: unknown) => e instanceof WriteError && e.status === 409,
    );
    assert.equal(stripePayCalls, 0, "payInvoice never called when live Stripe invoice balance drifted from approved terms");
    await assert.rejects(
      billCycle(t.db, inflatedStripe, orgId, {
        contractId: stripeContractId,
        idempotencyKey: "sub_retry_mismatch",
        originTime: null,
        selector: { index: 0, date: null },
        expectedInvoiceTarget: { invoiceId: "in_stale_other_invoice", amountMinor: "4999", currency: "CAD" },
      }, clock),
      (e: unknown) => e instanceof WriteError && e.status === 409,
    );

    // 7. cm.payment.reconciliation_resolve resolves rf_... refund amount and order currency
    const encodedRefundOpId = `rf_${Buffer.from(JSON.stringify({ r: refundId }), "utf8").toString("base64url")}`;
    const recon = await governed(rt, {
      action: "cm.payment.reconciliation_resolve",
      params: { operationId: encodedRefundOpId, resolution: "confirm", reason: "verified in gateway" },
      actor: owner,
      idempotencyKey: key(),
    });
    assert.equal(recon.kind, "executed");

    // 8. cm.payment.reconciliation_resolve supports unique bare order:<orderId>:<requestId>:<minor> operation keys
    const bareRecon = await governed(rt, {
      action: "cm.payment.reconciliation_resolve",
      params: { operationId: bareAuthKey, resolution: "confirm", reason: "verified auth capture" },
      actor: owner,
      idempotencyKey: key(),
    });
    assert.equal(bareRecon.kind, "executed");

    assert.equal(mock.proposals.length, 10);
    assert.deepEqual([mock.proposals[0]!.body.amountCents, mock.proposals[0]!.body.currency], [5000, "USD"]);
    assert.deepEqual([mock.proposals[1]!.body.amountCents, mock.proposals[1]!.body.currency], [7500, "CAD"]);
    assert.deepEqual([mock.proposals[2]!.body.amountCents, mock.proposals[2]!.body.currency], [12500, "CAD"]);
    assert.deepEqual([mock.proposals[3]!.body.amountCents, mock.proposals[3]!.body.currency], [1000000, "CAD"]);
    assert.deepEqual([mock.proposals[4]!.body.amountCents, mock.proposals[4]!.body.currency], [5000, "CAD"]);
    assert.deepEqual([mock.proposals[5]!.body.amountCents, mock.proposals[5]!.body.currency], [11000, "CAD"]);
    assert.equal(mock.proposals[5]!.body.target, `subscription:${contractId}`);
    assert.deepEqual([mock.proposals[6]!.body.amountCents, mock.proposals[6]!.body.currency], [11000, "CAD"]);
    assert.deepEqual([mock.proposals[7]!.body.amountCents, mock.proposals[7]!.body.currency], [4999, "CAD"]);
    assert.equal(mock.proposals[7]!.body.target, `subscription:${stripeContractId}`);
    assert.deepEqual([mock.proposals[8]!.body.amountCents, mock.proposals[8]!.body.currency], [3300, "CAD"]);
    assert.deepEqual([mock.proposals[9]!.body.amountCents, mock.proposals[9]!.body.currency], [8850, "CAD"]);

    // 9. Unquoted subscription cycle (no frozen snapshot / known invoice) fails closed instead of under-reporting exclusive tax
    await assert.rejects(
      governed(rt, {
        action: "cm.subscription.billing_attempt_create",
        params: { contractId, cycleIndex: 1, idempotencyKey: "sub_k_1" },
        actor: owner,
        idempotencyKey: key(),
      }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "money_amount_unavailable",
    );

    // 10. cm.order.collect_balance without an explicit bound scheduleId fails closed (prevents schedule substitution)
    const unboundCollect = { idOrNumber: orderId };
    const unboundPreview = await gov.preview("cm.order.collect_balance", unboundCollect, owner);
    assert.deepEqual([unboundPreview.decision, unboundPreview.code], ["deny", "money_amount_unavailable"]);
    await assert.rejects(
      governed(rt, { action: "cm.order.collect_balance", params: unboundCollect, actor: owner, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "money_amount_unavailable",
    );

    // 11. Unresolvable money action fails closed before contacting Action Ledger
    const unresolvedParams = { operationId: "op_missing", resolution: "confirm", reason: "verified" };
    const previewRes = await gov.preview("cm.payment.reconciliation_resolve", unresolvedParams, owner);
    assert.deepEqual([previewRes.decision, previewRes.code], ["deny", "money_amount_unavailable"]);
    await assert.rejects(
      governed(rt, { action: "cm.payment.reconciliation_resolve", params: unresolvedParams, actor: owner, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "money_amount_unavailable",
    );
    assert.equal(mock.proposals.length, 10, "Action Ledger was not called for unquoted, unbound, or unresolvable money actions");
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
    assert.equal(mock.delayedOutcomes[0]!.actionId, ledgerIdOf(out.request.baseRequestId));
    assert.equal(mock.delayedOutcomes[0]!.body.status, "succeeded");
    assert.equal(mock.actions.get(ledgerIdOf(out.request.baseRequestId))?.status, "succeeded");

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
    const actionId1 = ledgerIdOf(req1.baseRequestId);
    mock.actions.get(actionId1)!.status = "expired";
    mock.routeDelays = [{ match: new RegExp(`^GET /v1/actions/${actionId1}$`), delayMs: 80 }];
    const getPromise1 = gov.get(orgId, req1.id);
    await delay(20);
    await t.db.update(govRequests).set({ claimedAt: clock }).where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, req1.id)));
    const after1 = await getPromise1;
    assert.equal(after1.status, "approved", "claimed execution is not overwritten as expired");
    assert.ok(after1.claimedAt);

    // Case 2: remote action is denied while a concurrent caller claims the approved request during GET
    const req2 = await gov.submit({ action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() });
    assert.equal(req2.status, "approved");
    const actionId2 = ledgerIdOf(req2.baseRequestId);
    mock.declineInCockpit(actionId2, "wrong_judgment", "Late decline");
    mock.routeDelays = [{ match: new RegExp(`^GET /v1/actions/${actionId2}$`), delayMs: 80 }];
    const getPromise2 = gov.get(orgId, req2.id);
    await delay(20);
    await t.db.update(govRequests).set({ claimedAt: clock }).where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, req2.id)));
    const after2 = await getPromise2;
    assert.equal(after2.status, "approved", "claimed execution is not overwritten as rejected");
    assert.ok(after2.claimedAt);
  });

  test("(s) pinned expectedOrgId/expectedAgentId/commerceOrgId, optional kid validation, and comma-containing JSON rotation secrets", async () => {
    await fresh();
    const commaSecret = "prev-secret,with,commas-0123456789abcdef";
    mock.signingSecret = commaSecret;
    mock.acceptedSecrets = [ACTIVE_SECRET, commaSecret];
    mock.warrantKid = "k-2027-01.rot";

    const pinnedGov = makeGov({
      warrantSecret: ACTIVE_SECRET,
      warrantPreviousSecrets: parsePreviousWarrantSecrets(JSON.stringify([commaSecret])),
      expectedOrgId: LEDGER_ORG_ID,
      expectedAgentId: LEDGER_AGENT_ID,
      commerceOrgId: orgId,
    });

    // 1. Matching pinned orgId/agentId/commerceOrgId + valid kid + comma-containing rotation secret succeeds
    const ok = await governed(runtime(pinnedGov), {
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    assert.equal(ok.kind, "executed");
    assert.equal(ran.length, 1);

    // 2. Mismatched Action Ledger orgId fails closed even when warrant self-consistently matches the forged action envelope
    mock.actionOrgId = "org_DIFFERENT_TENANT";
    await assert.rejects(
      governed(runtime(pinnedGov), { action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "org_mismatch",
    );
    mock.actionOrgId = LEDGER_ORG_ID;

    // 3. Mismatched Action Ledger agentId fails closed even when warrant matches the forged action envelope
    mock.actionAgentId = "agt_OTHER_DEPLOY";
    await assert.rejects(
      governed(runtime(pinnedGov), { action: "cm.product.create", params: productParams(), actor: agent, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "agent_id_mismatch",
    );
    mock.actionAgentId = LEDGER_AGENT_ID;

    // 4. Different Commerce shop orgId is refused before calling Action Ledger
    const otherOrgId = randomUUID();
    const otherAgent: Actor = { ...agent, orgId: otherOrgId };
    const prevOther = await pinnedGov.preview("cm.product.create", productParams(), otherAgent);
    assert.deepEqual([prevOther.decision, prevOther.code], ["deny", "org_mismatch"]);
    await assert.rejects(
      pinnedGov.submit({ action: "cm.product.create", params: productParams(), actor: otherAgent, idempotencyKey: key() }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "org_mismatch",
    );
    await assert.rejects(
      pinnedGov.list(otherOrgId),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "org_mismatch",
    );
    await assert.rejects(
      pinnedGov.count!(otherOrgId),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "org_mismatch",
    );

    // 5. Invalid kid is rejected by signWarrantToken and by verifyWarrantToken
    const baseClaims: WarrantClaims = {
      warrantId: "war_kid",
      actionId: "act_kid",
      orgId: LEDGER_ORG_ID,
      agentId: LEDGER_AGENT_ID,
      action: "cm.product.create",
      payloadSha256: "a".repeat(64),
      issuedAt: clock.toISOString(),
      expiresAt: new Date(clock.getTime() + 60_000).toISOString(),
    };
    assert.throws(() => signWarrantToken({ ...baseClaims, kid: "bad kid" }, ACTIVE_SECRET), /warrant kid/);
    assert.throws(() => signWarrantToken({ ...baseClaims, kid: "" }, ACTIVE_SECRET), /warrant kid/);
    assert.throws(() => signWarrantToken({ ...baseClaims, kid: "a".repeat(129) }, ACTIVE_SECRET), /warrant kid/);
    const validKidToken = signWarrantToken({ ...baseClaims, kid: "k_2027-01" }, ACTIVE_SECRET);
    const verifiedValid = verifyWarrantToken(validKidToken, [ACTIVE_SECRET], { now: clock });
    assert.equal(verifiedValid.ok, true);
    if (verifiedValid.ok) assert.equal(verifiedValid.claims.kid, "k_2027-01");

    // Craft a signed token whose payload carries an invalid kid (with whitespace) and verify offline verifier rejects it
    const badEncoded = Buffer.from(canonicalizeRfc8785({ ...baseClaims, kid: "bad kid" }), "utf8").toString("base64url");
    const { createHmac } = await import("node:crypto");
    const badSig = createHmac("sha256", ACTIVE_SECRET).update(`war_v1.${badEncoded}`, "utf8").digest("base64url");
    assert.deepEqual(verifyWarrantToken(`war_v1.${badEncoded}.${badSig}`, [ACTIVE_SECRET], { now: clock }), {
      ok: false,
      reason: "invalid_kid",
    });

    assert.equal(ran.length, 1, "none of the rejected requests executed");
  });

  test("(t) mode-filtered claiming prevents legacy Base backlog starvation and inline reportOutcome rejects cross-mode reports without corrupting outbox", async () => {
    await fresh();
    const baseReqIds: string[] = [];
    for (let i = 0; i < 30; i++) {
      const legacyTime = new Date(clock.getTime() - (60_000 + i * 1_000));
      const baseReq = await insertRequest(t.db, "base", {
        orgId,
        action: "cm.product.create",
        params: productParams(),
        paramsSha256: "b".repeat(64),
        movesMoney: false,
        level: 2,
        requester: agent,
        idempotencyKey: key(),
        status: "approved",
        executor: "commerce",
        approval: "policy",
        reason: "base approved",
        baseRequestId: `base_req_legacy_${i}`,
        now: legacyTime,
      });
      baseReqIds.push(baseReq.id);
      await t.db.insert(govOutcomeOutbox).values({
        orgId,
        requestId: baseReq.id,
        outcome: { ok: true, detail: { status: 201, body: { id: `prod_base_${i}` } } },
        state: "pending",
        attempts: 0,
        nextAttemptAt: legacyTime,
        createdAt: legacyTime,
        updatedAt: legacyTime,
      });
    }

    const gov = makeGov();
    mock.force = { match: /\/complete$/, status: 503, body: { code: "unavailable" } };
    const alOut = await governed(runtime(gov), {
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    assert.equal(alOut.kind, "executed");

    // Inline cross-mode report() refuses without touching either outbox row
    const baseGov = baseGovernance(t.db, { url: mock.url, key: "fake_base_key", timeoutMs: 2_000 }, { now: () => clock });
    await assert.rejects(
      baseGov.report(orgId, alOut.request.id, { ok: true, detail: { status: 201, body: { id: "prod_1" } } }),
      (e: unknown) => e instanceof GovernanceError && e.status === 409 && e.code === "not_authorized_by_base",
    );
    await assert.rejects(
      gov.report(orgId, baseReqIds[0]!, { ok: true, detail: { status: 201, body: { id: "prod_base_0" } } }),
      (e: unknown) => e instanceof GovernanceError && e.status === 409 && e.code === "not_authorized_by_action_ledger",
    );

    // Even with 30 older due legacy Base reports and limit=5, ONE Action Ledger delivery immediately claims & delivers the Action Ledger row
    mock.force = null;
    clock = new Date(clock.getTime() + 60_000);
    const delivered = await gov.deliverOutcomes!({ orgId, limit: 5 });
    assert.deepEqual(delivered, { claimed: 1, delivered: 1, retrying: 0, refused: 0 });
    assert.equal(mock.completions.length, 1);
    assert.equal(mock.completions[0]!.actionId, ledgerIdOf(alOut.request.baseRequestId));

    const legacyRows = await t.db
      .select()
      .from(govOutcomeOutbox)
      .where(and(eq(govOutcomeOutbox.orgId, orgId), eq(govOutcomeOutbox.requestId, baseReqIds[0]!)));
    assert.equal(legacyRows[0]!.state, "pending", "legacy Base report stays pending and recoverable");
    assert.equal(legacyRows[0]!.claimId, null);
    assert.equal(legacyRows[0]!.attempts, 0);

    // Switching from action_ledger to base refuses unclaimed Action Ledger approvals BEFORE claiming or executing
    const unclaimedKey = key();
    const unclaimedParams = productParams();
    const unclaimedAl = await gov.submit({
      action: "cm.product.create",
      params: unclaimedParams,
      actor: agent,
      idempotencyKey: unclaimedKey,
    });
    assert.equal(unclaimedAl.status, "approved");
    const ranBefore = ran.length;
    await assert.rejects(
      governed(runtime(baseGov), {
        action: "cm.product.create",
        params: unclaimedParams,
        actor: agent,
        idempotencyKey: unclaimedKey,
      }),
      (e: unknown) => e instanceof GovernanceError && e.status === 409 && e.code === "not_authorized_by_base",
    );
    await assert.rejects(
      runApproved(runtime(baseGov), orgId, unclaimedAl.id),
      (e: unknown) => e instanceof GovernanceError && e.status === 409 && e.code === "not_authorized_by_base",
    );
    assert.equal(ran.length, ranBefore, "executor never ran under base mode for an Action Ledger approval");

    // Rolling-switch insert race: if a Base worker wins the same-key insert while Action Ledger POST /v1/actions is in flight,
    // Action Ledger's submit() rejects the foreign Base winner instead of executing it
    const raceKey = key();
    const raceParams = productParams();
    mock.defaultDecision = "require_approval";
    mock.routeDelays = [{ match: /^POST \/v1\/actions$/, delayMs: 80 }];
    const raceSubmit = gov.submit({ action: "cm.product.create", params: raceParams, actor: agent, idempotencyKey: raceKey });
    await delay(20);
    await insertRequest(t.db, "base", {
      orgId,
      action: "cm.product.create",
      params: raceParams,
      paramsSha256: paramsDigest(raceParams),
      movesMoney: false,
      level: 2,
      requester: agent,
      idempotencyKey: raceKey,
      status: "approved",
      executor: "commerce",
      approval: "policy",
      reason: "base won insert race",
      baseRequestId: "base_req_race_winner",
      now: clock,
    });
    await assert.rejects(
      raceSubmit,
      (e: unknown) => e instanceof GovernanceError && e.status === 409 && e.code === "not_authorized_by_action_ledger",
    );
    mock.routeDelays = [];
    mock.defaultDecision = "auto";
    const [unclaimedRow] = await t.db
      .select({ status: govRequests.status, claimedAt: govRequests.claimedAt })
      .from(govRequests)
      .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, unclaimedAl.id)));
    assert.deepEqual(unclaimedRow, { status: "approved", claimedAt: null });
  });

  test("(u) two shops sharing the same Idempotency-Key do not collide on a deployment-wide Action Ledger credential", async () => {
    await fresh();
    const orgB = randomUUID();
    await t.db.insert(orgs).values({ id: orgB, name: `org ${orgB}` });
    const agentB: Actor = { kind: "agent", id: randomUUID(), display: "Shop B Bot", role: "agent", orgId: orgB };

    const sharedKey = `shared-idem-${randomUUID()}`;
    const gov = makeGov();
    const outA = await governed(runtime(gov), {
      action: "cm.product.create",
      params: { title: "Shop A Jacket", handle: "shop-a-jacket" },
      actor: agent,
      idempotencyKey: sharedKey,
    });
    const outB = await governed(runtime(gov), {
      action: "cm.product.create",
      params: { title: "Shop B Boots", handle: "shop-b-boots" },
      actor: agentB,
      idempotencyKey: sharedKey,
    });
    assert.equal(outA.kind, "executed");
    assert.equal(outB.kind, "executed");
    assert.notEqual(outA.request.baseRequestId, outB.request.baseRequestId);
    assert.equal(mock.proposals.length, 2);
    assert.notEqual(mock.proposals[0]!.idempotencyKey, mock.proposals[1]!.idempotencyKey);
    assert.equal(outA.request.idempotencyKey, sharedKey);
    assert.equal(outB.request.idempotencyKey, sharedKey);
  });

  test("(v) human-approved requireApproval replay recovers with person metadata while unheld auto-approval still fails closed", async () => {
    await fresh();
    const gov = makeGov();
    const actorReqApproval: Actor = { ...agent, requireApproval: true };
    const k = key();
    const params = productParams();

    // 1. Simulate Action Ledger accepting pending_approval (Commerce crashed before saving locally), then human approves in Cockpit
    const proposal = buildActionLedgerProposal("cm.product.create", params, actorReqApproval);
    const remoteKey = remoteIdempotencyKey(orgId, k);
    const preRes = await fetch(`${mock.url}/v1/actions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${API_KEY}`,
        "content-type": "application/json",
        "idempotency-key": remoteKey,
      },
      body: JSON.stringify(proposal),
    });
    assert.equal(preRes.status, 202);
    const preJson = (await preRes.json()) as { action: { id: string } };
    mock.approveInCockpit(preJson.action.id, { approverUserId: "usr_human_reviewer", note: "Verified after crash" });

    // 2. Commerce retries with the same local Idempotency-Key -> recovers approved human decision & executes
    const recovered = await governed(runtime(gov), {
      action: "cm.product.create",
      params,
      actor: actorReqApproval,
      idempotencyKey: k,
    });
    assert.equal(recovered.kind, "executed");
    assert.equal(recovered.request.approval, "person");
    assert.equal(recovered.request.approverId, "usr_human_reviewer");
    assert.equal(recovered.request.level, 1);

    // 3. Unheld policy auto-approval (no human decision) on a requireApproval request STILL fails closed with 409
    const kUnheld = key();
    const pUnheld = productParams();
    const unheldProposal = buildActionLedgerProposal("cm.product.create", pUnheld, actorReqApproval);
    const unheldDigest = actionPayloadDigest(unheldProposal);
    const unheldRecordId = "act_unheld_99";
    const unheldWarrant = signWarrantToken(
      {
        warrantId: "war_unheld_99",
        actionId: unheldRecordId,
        orgId: LEDGER_ORG_ID,
        agentId: LEDGER_AGENT_ID,
        action: "cm.product.create",
        payloadSha256: unheldDigest,
        issuedAt: clock.toISOString(),
        expiresAt: new Date(clock.getTime() + 60_000).toISOString(),
      },
      ACTIVE_SECRET,
    );
    mock.force = {
      match: /^POST \/v1\/actions$/,
      status: 200,
      times: 1,
      body: {
        action: {
          id: unheldRecordId,
          orgId: LEDGER_ORG_ID,
          agentId: LEDGER_AGENT_ID,
          action: "cm.product.create",
          payloadSha256: unheldDigest,
          status: "approved",
          policyReason: "policy_auto_allowed",
        },
        warrant: unheldWarrant,
      },
    };
    await assert.rejects(
      governed(runtime(gov), {
        action: "cm.product.create",
        params: pUnheld,
        actor: actorReqApproval,
        idempotencyKey: kUnheld,
      }),
      (e: unknown) => e instanceof GovernanceError && e.status === 409 && e.code === "approval_hold_unavailable",
    );

    // 4. Pending-refresh get() ALSO refuses to promote a requireApproval request approved without a human decision
    const pendingAsk = await governed(runtime(gov), {
      action: "cm.product.create",
      params: productParams(),
      actor: actorReqApproval,
      idempotencyKey: key(),
    });
    assert.equal(pendingAsk.kind, "pending");
    const pendingRemote = mock.actions.get(ledgerIdOf(pendingAsk.request.baseRequestId))!;
    pendingRemote.status = "approved";
    pendingRemote.decision = undefined;
    pendingRemote.warrant = mock.mintWarrant(pendingRemote);
    await assert.rejects(
      gov.get(orgId, pendingAsk.request.id),
      (e: unknown) => e instanceof GovernanceError && e.status === 409 && e.code === "approval_hold_unavailable",
    );
  });

  test("(w) customer erasure wiping gov_receipts.detail preserves Action Ledger provenance, payload digest, and queued outcome delivery", async () => {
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

    // Also create an unclaimed approved request to prove runnable revalidation survives receipt erasure
    const unclaimed = await gov.submit({
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    assert.equal(unclaimed.status, "approved");

    // Simulate customer privacy erasure replacing every gov_receipts.detail with {"redacted": true}
    await t.db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('cm.privacy_erasure', 'on', true)`);
      await tx
        .update(govReceipts)
        .set({ detail: sql`jsonb_build_object('redacted', true)`, note: "[redacted]" })
        .where(eq(govReceipts.orgId, orgId));
    });

    // Runnable revalidation still works with exact stored payloadSha256 and provenance
    const revalidated = await gov.get(orgId, unclaimed.id);
    assert.equal(revalidated.status, "approved");

    // Queued outcome delivery still recognizes the Action Ledger origin and delivers cleanly
    mock.force = null;
    clock = new Date(clock.getTime() + 60_000);
    const delivered = await gov.deliverOutcomes!({ orgId });
    assert.deepEqual(delivered, { claimed: 1, delivered: 1, retrying: 0, refused: 0 });
    assert.equal(mock.completions.length, 1);
    assert.equal(mock.completions[0]!.actionId, ledgerIdOf(out.request.baseRequestId));
  });

  test("(x) retired signing key removed after warrant TTL still allows delayed /outcome recovery, while active unknown-key warrant fails closed", async () => {
    await fresh();
    // 1. Issue & execute under PREVIOUS_SECRET during an outage on /complete
    mock.signingSecret = PREVIOUS_SECRET;
    mock.warrantTtlMs = 60_000;
    mock.force = { match: /\/complete$/, status: 503, body: { code: "unavailable" } };
    const oldGov = makeGov({ warrantSecret: ACTIVE_SECRET, warrantPreviousSecrets: [PREVIOUS_SECRET] });
    const out = await governed(runtime(oldGov), {
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    assert.equal(out.kind, "executed");

    // 2. Warrant TTL elapses and operator retires PREV_SECRET completely from Commerce config (fresh cold-cache instance)
    mock.force = null;
    clock = new Date(clock.getTime() + 120_000);
    const rotatedGov = makeGov({ warrantSecret: ACTIVE_SECRET, warrantPreviousSecrets: [] });
    const delivered = await rotatedGov.deliverOutcomes!({ orgId });
    assert.deepEqual(delivered, { claimed: 1, delivered: 1, retrying: 0, refused: 0 });
    assert.equal(mock.delayedOutcomes.length, 1);
    assert.equal(mock.delayedOutcomes[0]!.actionId, ledgerIdOf(out.request.baseRequestId));
    assert.equal(mock.delayedOutcomes[0]!.body.status, "succeeded");

    // 3. Contrast: an ACTIVE (non-expired) warrant signed by an unknown key STILL fails closed (refused)
    mock.signingSecret = ACTIVE_SECRET;
    mock.warrantTtlMs = 300_000;
    mock.force = { match: /\/complete$/, status: 503, body: { code: "unavailable" } };
    const activeOut = await governed(runtime(rotatedGov), {
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    assert.equal(activeOut.kind, "executed");
    const activeRec = mock.actions.get(ledgerIdOf(activeOut.request.baseRequestId))!;
    // Re-sign the active warrant with an unknown secret while keeping it unexpired
    activeRec.warrant = signWarrantToken(
      {
        warrantId: "war_unknown_active",
        actionId: activeRec.id,
        orgId: LEDGER_ORG_ID,
        agentId: LEDGER_AGENT_ID,
        action: activeRec.action,
        payloadSha256: activeRec.payloadSha256,
        issuedAt: clock.toISOString(),
        expiresAt: new Date(clock.getTime() + 300_000).toISOString(),
      },
      UNKNOWN_SECRET,
    );
    mock.force = null;
    clock = new Date(clock.getTime() + 30_000);
    const coldRotated = makeGov({ warrantSecret: ACTIVE_SECRET, warrantPreviousSecrets: [] });
    const activeDelivered = await coldRotated.deliverOutcomes!({ orgId });
    assert.deepEqual(activeDelivered, { claimed: 1, delivered: 0, retrying: 0, refused: 1 });
  });

  test("(y) cold-cache outcome recovery enforces org/agent pins and payloadSha256 BEFORE branching on status", async () => {
    await fresh();
    const pinnedGov = () =>
      makeGov({ expectedOrgId: LEDGER_ORG_ID, expectedAgentId: LEDGER_AGENT_ID });

    // Helper: execute with /complete failing 503 to queue an outbox row, then mutate mock state before cold-cache delivery
    const queueOne = async () => {
      mock.force = { match: /\/complete$/, status: 503, body: { code: "unavailable" } };
      const out = await governed(runtime(pinnedGov()), {
        action: "cm.product.create",
        params: productParams(),
        actor: agent,
        idempotencyKey: key(),
      });
      assert.equal(out.kind, "executed");
      mock.force = null;
      return { requestId: out.request.id, actionId: ledgerIdOf(out.request.baseRequestId) };
    };

    // 1. Mismatched orgId on an `expired` lookup envelope is REFUSED (never posts /outcome)
    const q1 = await queueOne();
    const rec1 = mock.actions.get(q1.actionId)!;
    rec1.status = "expired";
    rec1.orgId = "org_wrong";
    clock = new Date(clock.getTime() + 60_000);
    assert.deepEqual(await pinnedGov().deliverOutcomes!({ orgId }), { claimed: 1, delivered: 0, retrying: 0, refused: 1 });
    assert.equal(mock.delayedOutcomes.length, 0);

    // 2. Mismatched agentId on a `succeeded` lookup envelope is REFUSED (never treated as already_settled)
    const q2 = await queueOne();
    const rec2 = mock.actions.get(q2.actionId)!;
    rec2.status = "succeeded";
    rec2.agentId = "agt_wrong";
    clock = new Date(clock.getTime() + 60_000);
    assert.deepEqual(await pinnedGov().deliverOutcomes!({ orgId }), { claimed: 1, delivered: 0, retrying: 0, refused: 1 });

    // 3. Mismatched payloadSha256 on an `outcome_unknown` lookup envelope is REFUSED (never posts /outcome)
    const q3 = await queueOne();
    const rec3 = mock.actions.get(q3.actionId)!;
    rec3.status = "outcome_unknown";
    rec3.payloadSha256 = "f".repeat(64);
    clock = new Date(clock.getTime() + 60_000);
    assert.deepEqual(await pinnedGov().deliverOutcomes!({ orgId }), { claimed: 1, delivered: 0, retrying: 0, refused: 1 });
    assert.equal(mock.delayedOutcomes.length, 0);

    // 4. Lookup envelope matches, but recovered signed warrant carries a different payloadSha256 -> REFUSED
    const q4 = await queueOne();
    const rec4 = mock.actions.get(q4.actionId)!;
    rec4.warrant = signWarrantToken(
      {
        warrantId: "war_diff_digest",
        actionId: rec4.id,
        orgId: LEDGER_ORG_ID,
        agentId: LEDGER_AGENT_ID,
        action: rec4.action,
        payloadSha256: "e".repeat(64),
        issuedAt: clock.toISOString(),
        expiresAt: new Date(clock.getTime() + 300_000).toISOString(),
      },
      ACTIVE_SECRET,
    );
    clock = new Date(clock.getTime() + 60_000);
    assert.deepEqual(await pinnedGov().deliverOutcomes!({ orgId }), { claimed: 1, delivered: 0, retrying: 0, refused: 1 });
    assert.equal(mock.completions.length, 0);

    // 5. Runnable approval revalidation validates envelope identity & digest BEFORE closing local request on `expired` or `denied`
    const unclaimed = await pinnedGov().submit({
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    assert.equal(unclaimed.status, "approved");
    const unclaimedRec = mock.actions.get(ledgerIdOf(unclaimed.baseRequestId))!;
    unclaimedRec.status = "expired";
    unclaimedRec.orgId = "org_wrong";
    await assert.rejects(
      pinnedGov().get(orgId, unclaimed.id),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "org_mismatch",
    );
    const [stillApproved] = await t.db
      .select({ status: govRequests.status })
      .from(govRequests)
      .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, unclaimed.id)));
    assert.equal(stillApproved!.status, "approved", "mismatched expired envelope never expired local approval");

    // 6. Pending refresh validates envelope digest BEFORE marking local pending request denied
    mock.defaultDecision = "require_approval";
    const pendingReq = await pinnedGov().submit({
      action: "cm.product.create",
      params: productParams(),
      actor: agent,
      idempotencyKey: key(),
    });
    assert.equal(pendingReq.status, "pending");
    const pendingRec = mock.actions.get(ledgerIdOf(pendingReq.baseRequestId))!;
    pendingRec.status = "denied";
    pendingRec.payloadSha256 = "d".repeat(64);
    await assert.rejects(
      pinnedGov().get(orgId, pendingReq.id),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "payload_digest_mismatch",
    );
    const [stillPending] = await t.db
      .select({ status: govRequests.status })
      .from(govRequests)
      .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, pendingReq.id)));
    assert.equal(stillPending!.status, "pending", "mismatched denied envelope never rejected local pending request");
  });

  test("(z) stale-claim recovery requires live Action Ledger authorization before reclaiming, while preserving result replay and outcome_unknown reconciliation", async () => {
    await fresh();
    const gov = makeGov();
    const refundParams = { orderId: randomUUID(), amountMinor: 1500, currency: "USD" };

    // 1. Stale claim on a resumable action (`cm.payment.refund`) with NO executionResult: if warrant expired, BOTH submit() replay and runApproved() refuse without executing
    const k1 = key();
    const approved1 = await gov.submit({ action: "cm.payment.refund", params: refundParams, actor: agent, idempotencyKey: k1 });
    assert.equal(approved1.status, "approved");
    const staleAt = new Date(clock.getTime() - STALE_CLAIM_MS - 60_000);
    await t.db
      .update(govRequests)
      .set({ claimedAt: staleAt })
      .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, approved1.id)));
    clock = new Date(clock.getTime() + mock.warrantTtlMs + 60_000);
    const ranBefore = ran.length;
    await assert.rejects(
      governed(runtime(gov), { action: "cm.payment.refund", params: refundParams, actor: agent, idempotencyKey: k1 }),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "warrant_expired",
    );
    await assert.rejects(
      runApproved(runtime(gov), orgId, approved1.id),
      (e: unknown) => e instanceof GovernanceError && e.status === 403 && e.code === "warrant_expired",
    );
    assert.equal(ran.length, ranBefore, "stale claim never executed after warrant expiry");
    const [row1] = await t.db
      .select({ status: govRequests.status, claimedAt: govRequests.claimedAt })
      .from(govRequests)
      .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, approved1.id)));
    assert.equal(row1!.status, "approved", "stale claimed row is not overwritten as expired");
    assert.ok(row1!.claimedAt);

    // 2. Same stale-claim check when remote action is denied
    const k2 = key();
    const approved2 = await gov.submit({ action: "cm.payment.refund", params: refundParams, actor: agent, idempotencyKey: k2 });
    await t.db
      .update(govRequests)
      .set({ claimedAt: new Date(clock.getTime() - STALE_CLAIM_MS - 60_000) })
      .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, approved2.id)));
    mock.declineInCockpit(ledgerIdOf(approved2.baseRequestId), "revoked", "Revoked after crash");
    await assert.rejects(
      runApproved(runtime(gov), orgId, approved2.id),
      (e: unknown) => e instanceof GovernanceError && e.status === 409 && e.code === "action_not_executable",
    );
    assert.equal(ran.length, ranBefore, "stale claim never executed after remote denial");

    // 3. Preserves delivery of already-performed effects: when executionResult IS stored on a stale claim, runApproved replays and delivers it even after warrant expiry
    const k3 = key();
    const approved3 = await gov.submit({ action: "cm.payment.refund", params: refundParams, actor: agent, idempotencyKey: k3 });
    await t.db
      .update(govRequests)
      .set({
        claimedAt: new Date(clock.getTime() - STALE_CLAIM_MS - 60_000),
        executionResult: { status: 200, body: { id: "re_already_done" } },
      })
      .where(and(eq(govRequests.orgId, orgId), eq(govRequests.id, approved3.id)));
    clock = new Date(clock.getTime() + mock.warrantTtlMs + 60_000);
    const replayed = await runApproved(runtime(gov), orgId, approved3.id);
    assert.equal(replayed.kind, "executed");
    assert.equal(replayed.request.status, "executed");
    assert.deepEqual(replayed.result, { status: 200, body: { id: "re_already_done" } });
    assert.equal(ran.length, ranBefore, "replayed stored result without re-running executor");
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
