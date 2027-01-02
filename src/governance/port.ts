// The governance port. Every governed write in Commerce (the admin catalog API, ending a hold, recovering a checkout, a refund) asks this port
// before it runs and tells it the outcome after. Two adapters sit behind it and decide the same questions with the same checks:
//
//   standalone  Commerce decides, with the policy in policy.ts (an org may override it in cm__gov_policy). The default.
//   base        Base decides. Commerce asks over HTTP (base.ts), runs what moves no money, and reports. Base refuses to let an outside system
//               move money, so Commerce hands a money action to Base and does not run it.
//
// The lifecycle is Base's (base-v1-plan.md, "3a. Commerce asks"): preview, submit, decide, execute, report. Cart, checkout and webhooks stay off this port.
import type { ActionName } from "./actions.ts";
import type { Scope } from "./keys.ts";

export type GovernanceMode = "standalone" | "base" | "action_ledger";
export type Level = 0 | 1 | 2 | 3;
export type Role = "owner" | "staff" | "agent";

export const ACTION_LEDGER_REF_PREFIX = "al:";
const ACTION_LEDGER_ACTION_ID_RE = /^[A-Za-z0-9_.-]{1,128}$/;
const ACTION_LEDGER_DIGEST_RE = /^[0-9a-f]{64}$/;
const ACTION_LEDGER_REF_RE = /^al:([A-Za-z0-9_.-]{1,128}):([0-9a-f]{64})$/;

/**
 * Encodes an Action Ledger action id and canonical payload SHA-256 into `cm__gov_requests.base_request_id`.
 * Stored in the erasure-immune reference column (matching `^[A-Za-z0-9_.:-]+$`) so customer privacy
 * erasure on `cm__gov_receipts.detail` never strips Action Ledger provenance or payload digest binding.
 */
export function encodeActionLedgerRef(actionId: string, payloadSha256: string): string {
  if (!ACTION_LEDGER_ACTION_ID_RE.test(actionId)) {
    throw new Error("Invalid Action Ledger action id");
  }
  if (!ACTION_LEDGER_DIGEST_RE.test(payloadSha256)) {
    throw new Error("Invalid Action Ledger payloadSha256");
  }
  return `${ACTION_LEDGER_REF_PREFIX}${actionId}:${payloadSha256}`;
}

export function parseActionLedgerRef(ref: string | null | undefined): { readonly actionId: string; readonly payloadSha256: string } | null {
  if (typeof ref !== "string") return null;
  const match = ACTION_LEDGER_REF_RE.exec(ref);
  if (!match) return null;
  return { actionId: match[1]!, payloadSha256: match[2]! };
}

export const isActionLedgerRef = (ref: string | null | undefined): boolean => parseActionLedgerRef(ref) !== null;

/** Who is asking. An agent acts for one named person (`onBehalfOf`). `id` is the key row's id and `principalId` the person it stands for (many keys, one person); the shared admin token is the owner `admin-token`. */
/** `requireApproval`: the caller asked (X-Archway-Approval: required) for a person to approve even what policy lets it do. It only ever adds a step. */
/** `staffScopes`: set only for a staff person's key in `scoped` mode (db/0868): it reaches only these resources (staff-scopes.ts). Absent: what its role opens. */
export type Actor = {
  kind: "person" | "agent"; id: string; display: string; role: Role; orgId: string; onBehalfOf?: string; requireApproval?: true; principalId?: string; app?: AppActor;
  staffScopes?: readonly Scope[];
};

/**
 * An app calling with its access token is an agent: `id` is the installation, `onBehalfOf` the person it acts for (the person who signed in for an
 * online token, the person who installed it for an offline one), so the four-eyes rules apply as they do to any agent. `app` names who it is for the ledger.
 */
export type AppActor = { appId: string; installationId: string; title: string; clientId: string; userKeyId?: string };

export const isOwnerPerson = (actor: Actor): boolean => actor.kind === "person" && actor.role === "owner" && !actor.app;

/** The person behind an actor, for the four-eyes rules: the same for every key of one person, and for an agent and the person it acts for. Older requests, which stored no principal, fall back to their key ids. */
export const principalIdOf = (a: Pick<Actor, "kind" | "id" | "onBehalfOf" | "principalId">): string => a.principalId ?? (a.kind === "agent" && a.onBehalfOf ? a.onBehalfOf : a.id);

/** Plain JSON, exactly what the action's executor reads. */
export type Params = Record<string, unknown>;

export type Decision = {
  decision: "allow" | "needs_approval" | "deny";
  reason: string;
  /** L0 observe, L1 propose (a person approves), L2 act and notify, L3 act silently. */
  level: Level;
  movesMoney: boolean;
  /** Why an `allow` is allowed: the policy, or the owner acting directly on a level 1 action. */
  approval?: "policy" | "self_owner";
  /** A short machine-readable reason for a `deny`, such as `unknown_action`, `policy_invalid` or `decider_unavailable`. */
  code?: string;
};

/**
 * `outcome_unknown`: the action was started and may have had its effect (a provider timed out), and how it ended is not known. It is neither `failed`
 * (final, and the effect may be done) nor `approved` (which says nothing started). The same idempotency key runs it again; the executor looks for the
 * earlier try's work before it acts.
 *
 * `closed`: an owner ended a request Base held, here, with a reason, because Base could not or would not (cm.approval.close). Closing ends the governance hold. The payment outcome can still be unknown.
 */
export type RequestStatus = "pending" | "approved" | "rejected" | "executed" | "failed" | "expired" | "outcome_unknown" | "closed";
/** How an action ended: it did, it did not, or it is not known whether it did (`unknown`: tell the decider so; it must not read it as a failure). */
/** A failure or an unknown end is stored as a `code` and a fixed sentence (src/governance/failure.ts), never the raw message; rows stored before `code` existed hold the raw one. */
export type Outcome = { ok: true; detail?: unknown } | { ok: false; error: string; code?: string } | { unknown: true; reason: string; code?: string };
/** An outcome with an end: not `unknown`. */
export type FinalOutcome = Exclude<Outcome, { unknown: true }>;
export const isUnknownOutcome = (o: Outcome): o is { unknown: true; reason: string; code?: string } => "unknown" in o;

/** What one run of the durable outcome report did. */
export type DeliveryResult = { claimed: number; delivered: number; retrying: number; refused: number };

export type GovRequest = {
  id: string;
  orgId: string;
  action: ActionName;
  params: Params;
  paramsSha256: string;
  movesMoney: boolean;
  level: Level;
  requester: Actor;
  idempotencyKey: string;
  status: RequestStatus;
  /** Who runs the action once it is approved. */
  executor: "commerce" | "base";
  approval: "policy" | "self_owner" | "person" | null;
  approverId: string | null;
  decisionNote: string | null;
  decidedAt: Date | null;
  reason: string;
  claimedAt: Date | null;
  /** When a caller first claimed it to run it: set once, never moved. A payment link's life counts from here. */
  firstRunAt: Date | null;
  outcome: Outcome | null;
  baseRequestId: string | null;
  expiresAt: Date;
  createdAt: Date;
};

/** What a caller of the port did wrong or what the decider refused. `status` is the HTTP status a route answers with. */
export class GovernanceError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 503;
  readonly code: string;
  constructor(status: GovernanceError["status"], code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface Governance {
  readonly mode: GovernanceMode;
  /** Would this be allowed? Writes nothing. Never throws: a decider that cannot answer is a `deny` with code `decider_unavailable`. */
  preview(action: string, params: Params, actor: Actor): Promise<Decision>;
  /**
   * Asks for the action and returns the request: `approved` (run it), `pending` (a person must decide) or throws GovernanceError when denied.
   * The same idempotency key returns the same request; the same key with other parameters is a 409 `idempotency_conflict`.
   */
  submit(input: { action: string; params: Params; actor: Actor; idempotencyKey: string }): Promise<GovRequest>;
  /** A person approves or rejects a pending request. Throws GovernanceError when the approver may not, or the request is no longer pending. */
  decide(orgId: string, requestId: string, approver: Actor, verdict: "approve" | "reject", note?: string): Promise<GovRequest>;
  /**
   * Tells the decider how the action ended. Repeating it with the same outcome changes nothing. An `unknown` outcome is recorded here first (the request
   * becomes `outcome_unknown`) whatever the decider says. A final outcome is settled here only once the decider has taken it, or could not be asked: then it
   * is queued and sent later (`deliverOutcomes`). A decider that refuses it settles nothing and the refusal is thrown.
   */
  report(orgId: string, requestId: string, outcome: Outcome): Promise<GovRequest>;
  /** Sends the outcomes the decider has not been told yet, those that are due; the cron route calls this. Standalone has none. `orgId` limits it to one shop. */
  deliverOutcomes?(opts?: { orgId?: string; limit?: number }): Promise<DeliveryResult>;
  /** The request as it stands now. In base mode a pending request is asked of Base first, because a person may have approved it there. */
  get(orgId: string, requestId: string): Promise<GovRequest>;
  list(orgId: string, status?: RequestStatus): Promise<GovRequest[]>;
  /** Optional read-only count for sidebar badges (avoids materializing full JSONB rows or write transactions). */
  count?(orgId: string, status?: RequestStatus): Promise<number>;
}
