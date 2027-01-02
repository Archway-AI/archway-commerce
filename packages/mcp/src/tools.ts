import type { Engine, EngineAnswer } from "./engine.ts";
import { EngineUnreachable, ResponseAmbiguous } from "./engine.ts";
import { ArgumentError, readRequest, writeRequest } from "./request.ts";
import type { Args } from "./request.ts";
import type { Toolset } from "./config.ts";
import { problems, uuidProblems } from "./validate.ts";

export type OperatorManifest = {
  version: string;
  writes: { tool: string; action: string; summary: string; inputSchema: Schema; http: { method: string; path: string }; agent_outcome: string; moves_money: boolean; over?: { above: number; level: number; measured?: string } }[];
  reads: { tool: string; method: string; path: string; summary: string; query?: Schema }[];
};
type Schema = { type?: unknown; properties?: Record<string, Record<string, unknown>>; required?: string[]; [k: string]: unknown };

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
export type Tool = {
  name: string;
  description: string;
  inputSchema: Schema;
  annotations: { title: string; readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  run(args: Args): Promise<ToolResult>;
};

const ENGINE_DERIVED_PRICE_FIELDS = ["fromMinor", "toMinor"];
const NOT_TOOLS = new Set(["manifest_actions"]);

const text = (value: unknown): ToolResult["content"] => [{ type: "text", text: JSON.stringify(value, null, 2) }];
const failure = (value: unknown): ToolResult => ({ content: text(value), isError: true });

const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,200}$/;
const RESERVED_PREFIX = "module-event:";
const IDEMPOTENCY_KEY_RULE = "Required. A stable key for this one intent, 1 to 200 printable ASCII characters without spaces, such as refund-order-1042-damaged. "
  + "Make it once, before the first attempt, and send the same key on every retry: if a call times out or its answer is lost, the retry converges on the first action or proposal instead of running it twice. Use a new key only for a new intent.";

function keyProblem(key: unknown): string | null {
  if (key === undefined || key === null || (typeof key === "string" && !key.trim())) {
    return "idempotencyKey is required on every write. Pass a stable key made once per intent and reuse it on retries, so a retry after a timeout or lost answer converges on one action or proposal.";
  }
  if (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key)) return "idempotencyKey must be 1 to 200 printable ASCII characters without spaces";
  if (key.startsWith(RESERVED_PREFIX)) return `idempotencyKey must not begin with ${RESERVED_PREFIX}, which the engine reserves`;
  return null;
}

function writeToolInputSchema(schema: Schema): Schema {
  const { $schema: _s, ...rest } = schema as Schema & { $schema?: string };
  const properties = Object.fromEntries(Object.entries(rest.properties ?? {}).map(([k, v]) => [k, ENGINE_DERIVED_PRICE_FIELDS.includes(k) ? { ...v, description: `${(v.description as string | undefined) ?? "Minor units"}. Optional: the engine reads the stored price itself.` } : v]));
  properties.idempotencyKey = { type: "string", minLength: 1, maxLength: 200, pattern: IDEMPOTENCY_KEY.source, description: IDEMPOTENCY_KEY_RULE };
  return { ...rest, properties, required: [...(rest.required ?? []).filter((k) => !ENGINE_DERIVED_PRICE_FIELDS.includes(k)), "idempotencyKey"], additionalProperties: false };
}

const DESTRUCTIVE = /\.(delete|redact|unsubscribe)$/;

function describeWrite(w: OperatorManifest["writes"][number]): string {
  const rule = w.moves_money
    ? "Moves money: it never runs without a person's approval, whatever this agent's key or the action's level."
    : w.agent_outcome === "is proposed: it waits for a person to approve it" ? "By default this is proposed and waits for a person to approve it."
      : "By default this runs and the person the agent acts for is told.";
  const size = w.over ? ` Above ${w.over.above}${w.over.measured ? ` (${w.over.measured})` : ""} it waits for a person.` : "";
  return `${w.summary} ${rule}${size} Requires idempotencyKey: reuse it on retries. The answer names the receipt id, or the pending approval to poll with commerce_approval_status.`;
}

export type Built = { tools: Tool[]; byName: Map<string, Tool> };

function pending(engine: Engine, action: string, body: Record<string, unknown>) {
  const id = String(body.requestId);
  return {
    outcome: "pending_approval", action, approval: {
      id, level: body.level, reason: body.reason,
      who_can_approve: "an owner or staff member of this shop, other than this agent. A rule marked twoPeople also excludes the person the agent acts for.",
      link: engine.link(`/approvals/${id}`),
    },
    next: `Not done yet. Poll commerce_approval_status with this id; the action runs when a person approves it.`,
  };
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const receiptOf = (engine: Engine, governanceRequest: string | null | undefined) =>
  governanceRequest ? { requestId: governanceRequest, link: engine.link(`/approvals/${governanceRequest}`) } : null;

function uncertainWrite(
  engine: Engine,
  action: string,
  idempotencyKey: string,
  opts: { status?: number; governanceRequest?: string | null; message: string; error?: unknown },
): ToolResult {
  return failure({
    outcome: "uncertain",
    action,
    ...(opts.status === undefined ? {} : { status: opts.status }),
    receipt: receiptOf(engine, opts.governanceRequest),
    idempotencyKey,
    message: opts.message,
    ...(opts.error === undefined ? {} : { error: opts.error }),
    next: "The write may or may not have been applied by the engine. Retry this call with the same idempotencyKey or inspect status (or commerce_approval_status if a receipt id is present). Do not make a new key for this intent.",
  });
}

export type WriteRequestContext = {
  idOrNumber?: string | null;
  scheduleId?: string | null;
  operationId?: string | null;
  resolution?: string | null;
};

function nonEmptyOrderRefParam(value: unknown): string | null {
  const s = nonEmptyString(value);
  if (s !== null) return s;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}

function extractRequestContext(input: unknown): WriteRequestContext | undefined {
  if (!isPlainObject(input)) return undefined;
  const body = isPlainObject(input.body) ? input.body : null;
  const idOrNumber = nonEmptyOrderRefParam(input.idOrNumber)
    ?? nonEmptyOrderRefParam(input.orderId)
    ?? (body ? (nonEmptyOrderRefParam(body.idOrNumber) ?? nonEmptyOrderRefParam(body.orderId)) : null);
  const scheduleId = nonEmptyString(input.scheduleId) ?? (body ? nonEmptyString(body.scheduleId) : null);
  const operationId = nonEmptyString(input.operationId) ?? (body ? nonEmptyString(body.operationId) : null);
  const resolution = nonEmptyString(input.resolution) ?? (body ? nonEmptyString(body.resolution) : null);
  if (!idOrNumber && !scheduleId && !operationId && !resolution) return undefined;
  return { idOrNumber, scheduleId, operationId, resolution };
}

function writeTool(engine: Engine, w: OperatorManifest["writes"][number]): Tool {
  const schema = writeToolInputSchema(w.inputSchema);
  return {
    name: w.tool, description: describeWrite(w), inputSchema: schema,
    annotations: { title: w.action, readOnlyHint: false, destructiveHint: w.moves_money || DESTRUCTIVE.test(w.action), idempotentHint: true, openWorldHint: false },
    async run(args) {
      const missingKey = keyProblem(args.idempotencyKey);
      if (missingKey) return failure({ outcome: "invalid_input", action: w.action, problems: [missingKey], sent: false });
      const bad = [...problems(schema, args), ...uuidProblems(schema, args)];
      if (bad.length) return failure({ outcome: "invalid_input", action: w.action, problems: bad, sent: false });
      const { idempotencyKey, ...input } = args as Args & { idempotencyKey: string };
      let call;
      try { call = writeRequest(w, input); } catch (e) {
        if (e instanceof ArgumentError) return failure({ outcome: "invalid_input", action: w.action, problems: [e.message], sent: false });
        throw e;
      }
      let answer: EngineAnswer;
      try {
        answer = await engine.call({ ...call, headers: w.moves_money ? { "x-archway-approval": "required" } : undefined, idempotencyKey });
      } catch (e) {
        if (e instanceof ResponseAmbiguous) {
          return uncertainWrite(engine, w.action, idempotencyKey, {
            status: e.status,
            governanceRequest: e.governanceRequest,
            message: e.message,
          });
        }
        return unreachable(e, idempotencyKey);
      }
      return classifyWriteAnswer(engine, w.action, answer, idempotencyKey, extractRequestContext(input));
    },
  };
}

function unreachable(e: unknown, idempotencyKey?: string): ToolResult {
  if (!(e instanceof EngineUnreachable)) throw e;
  if (idempotencyKey === undefined) return failure({ outcome: "engine_unreachable", message: e.message });
  return failure({
    outcome: "engine_unreachable", message: e.message, idempotencyKey,
    next: "The write may or may not have reached the engine. Retry this call with the same idempotencyKey: the engine answers with the first result instead of acting twice. Do not make a new key for this intent.",
  });
}

const FAILED_STATUSES = new Set(["failed", "error", "refused", "rejected", "denied", "expired", "provider_failed"]);
const CANCELLED_STATUSES = new Set(["cancelled", "canceled"]);
const DECLINED_STATUSES = new Set(["declined"]);
const UNCERTAIN_CONFLICT_CODES = new Set(["in_progress", "executed_by_base", "idempotency_conflict"]);
const PENDING_STATUSES = new Set([
  "pending", "processing", "queued", "reconciling", "accepted", "in_progress", "submitted",
  "requires_action", "requires_capture", "requires_confirmation", "needs_manual_resolution", "pending_approval",
  "pending_provider", "ownership_bound_pending", "provider_pending",
  "local_settlement_pending", "checkout_release_pending", "submitted_for_settlement",
  "settling", "settlement_pending", "authorizing", "pendingsettlement", "capturedpendingsettlement",
  "pending_settlement",
]);
const CAPTURE_POSITIVE_STATUSES = new Set(["paid", "partially_paid", "captured"]);
const VOID_POSITIVE_STATUSES = new Set(["voided"]);
const REFUND_POSITIVE_STATUSES = new Set(["succeeded"]);
const COLLECT_BALANCE_ORDER_STATUSES = new Set(["paid", "partially_paid"]);
const GENERIC_FINANCIAL_SETTLED_STATUSES = new Set([
  "succeeded", "success", "completed", "confirmed", "paid", "partially_paid", "settled", "captured", "voided", "refunded", "ok",
]);
const RECONCILIATION_RESOLUTIONS = ["confirm", "refund_or_void", "bind_candidate", "mark_failed"] as const;
type ReconciliationResolution = (typeof RECONCILIATION_RESOLUTIONS)[number];
const RECONCILIATION_RESULT_STATES = new Set(["confirmed", "refused", "reconciling", "needs_manual_resolution"]);
const RECONCILIATION_NON_TERMINAL_STATES = new Set(["reconciling", "needs_manual_resolution", "unknown", "sent", "pending"]);
const RECONCILIATION_RESOLUTION_STATUSES = new Set([
  "resolved",
  "ownership_bound_pending",
  "provider_pending",
  "provider_failed",
  "local_settlement_pending",
  "checkout_release_pending",
]);
const RECONCILIATION_RESOLVED_STATES = new Set(["confirmed", "refused"]);
const RESOLVED_STATE_BY_RESOLUTION: Record<ReconciliationResolution, "confirmed" | "refused"> = {
  confirm: "confirmed",
  bind_candidate: "confirmed",
  refund_or_void: "refused",
  mark_failed: "refused",
};
const RESOLVED_CONFIRM_STATUSES: ReadonlySet<string> = new Set([
  "paid",
  "authorized",
  "voided",
  "succeeded",
  "completed",
  "settled",
  "captured",
  "refunded",
]);
const RESOLVED_BIND_CANDIDATE_STATUSES: ReadonlySet<string> = new Set([
  "succeeded",
  "completed",
  "refunded",
  "settled",
]);
const RESOLVED_REFUND_OR_VOID_STATUSES: ReadonlySet<string> = new Set([
  "refunded",
  "voided",
  "succeeded",
  "completed",
  "settled",
]);
const RESOLVED_MARK_FAILED_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "declined",
  "denied",
  "voided",
  "expired",
  "canceled",
  "cancelled",
  "refused",
  "rejected",
  "settlement_declined",
  "processor_declined",
  "gateway_rejected",
  "authorization_expired",
  "payment_failed",
  "not_found",
  "absent",
  "authorized",
  "paid",
]);
const RECON_CAPTURE_CONFIRM_STATUSES: ReadonlySet<string> = new Set([
  "paid",
  "settled",
  "captured",
  "completed",
  "succeeded",
]);
const RECON_CHECKOUT_CONFIRM_WITH_AUTH_STATUSES: ReadonlySet<string> = new Set([
  ...RECON_CAPTURE_CONFIRM_STATUSES,
  "authorized",
]);
const RECON_VOID_CONFIRM_STATUSES: ReadonlySet<string> = new Set(["voided"]);
const RECON_VOID_MARK_FAILED_FORBIDDEN: ReadonlySet<string> = new Set([
  "voided",
  "canceled",
  "cancelled",
]);
const RECON_REFUND_MARK_FAILED_FORBIDDEN: ReadonlySet<string> = new Set([
  "paid",
  "authorized",
  "succeeded",
  "completed",
  "refunded",
  "settled",
]);
const RECON_CHECKOUT_MARK_FAILED_FORBIDDEN: ReadonlySet<string> = new Set([
  "paid",
  "authorized",
  "succeeded",
  "completed",
  "settled",
  "captured",
  "refunded",
]);

const KNOWN_RECONCILIATION_PROVIDERS: ReadonlySet<string> = new Set([
  "stripe",
  "braintree",
  "adyen",
  "nmi",
  "authorizenet",
  "paypal",
]);

const RECON_BIND_CANDIDATE_PROVIDERS: ReadonlySet<string> = new Set([
  "paypal",
  "braintree",
]);

const EMPTY_RECON_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze([]);
const CONFIRM_AND_FAIL_RECON_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["confirm", "mark_failed"]);
const CHECKOUT_CONFIRM_RECON_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["confirm", "refund_or_void", "mark_failed"]);
const BINDABLE_REFUND_RECON_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["confirm", "bind_candidate", "mark_failed"]);
const MARK_FAILED_ONLY_RECON_RESOLUTIONS: readonly ReconciliationResolution[] = Object.freeze(["mark_failed"]);

function allowedResolutionsForReconciliation(provider: string, operation: string): readonly ReconciliationResolution[] {
  if (!KNOWN_RECONCILIATION_PROVIDERS.has(provider) || !operation) {
    return EMPTY_RECON_RESOLUTIONS;
  }
  if (operation === "external_refund") {
    return RECON_BIND_CANDIDATE_PROVIDERS.has(provider)
      ? CONFIRM_AND_FAIL_RECON_RESOLUTIONS
      : EMPTY_RECON_RESOLUTIONS;
  }
  switch (operation) {
    case "confirm":
      return CHECKOUT_CONFIRM_RECON_RESOLUTIONS;
    case "refund":
      return RECON_BIND_CANDIDATE_PROVIDERS.has(provider)
        ? BINDABLE_REFUND_RECON_RESOLUTIONS
        : MARK_FAILED_ONLY_RECON_RESOLUTIONS;
    case "refund_poll":
    case "credit":
      return MARK_FAILED_ONLY_RECON_RESOLUTIONS;
    case "capture":
    case "order_capture":
    case "void":
    case "order_void":
    case "authorize":
    case "chargeMit":
    case "payment":
      return CONFIRM_AND_FAIL_RECON_RESOLUTIONS;
    default:
      return EMPTY_RECON_RESOLUTIONS;
  }
}
const RECON_CAPTURE_MARK_FAILED_STATUSES: ReadonlySet<string> = new Set(
  [...RESOLVED_MARK_FAILED_STATUSES].filter((status) => !RECON_CAPTURE_CONFIRM_STATUSES.has(status)),
);
const RECON_VOID_MARK_FAILED_STATUSES: ReadonlySet<string> = new Set(
  [...RESOLVED_MARK_FAILED_STATUSES].filter((status) => !RECON_VOID_MARK_FAILED_FORBIDDEN.has(status)),
);
const RECON_REFUND_MARK_FAILED_STATUSES: ReadonlySet<string> = new Set(
  [...RESOLVED_MARK_FAILED_STATUSES].filter((status) => !RECON_REFUND_MARK_FAILED_FORBIDDEN.has(status)),
);
const RECON_CHECKOUT_MARK_FAILED_STATUSES: ReadonlySet<string> = new Set(
  [...RESOLVED_MARK_FAILED_STATUSES].filter((status) => !RECON_CHECKOUT_MARK_FAILED_FORBIDDEN.has(status)),
);

const RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_RESOLUTION: Readonly<
  Record<ReconciliationResolution, ReadonlySet<string>>
> = Object.freeze({
  confirm: RESOLVED_CONFIRM_STATUSES,
  bind_candidate: RESOLVED_BIND_CANDIDATE_STATUSES,
  refund_or_void: RESOLVED_REFUND_OR_VOID_STATUSES,
  mark_failed: RESOLVED_MARK_FAILED_STATUSES,
});

const RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION: Readonly<
  Record<string, Readonly<Partial<Record<ReconciliationResolution, ReadonlySet<string>>>>>
> = Object.freeze({
  capture: Object.freeze({
    confirm: RECON_CAPTURE_CONFIRM_STATUSES,
    mark_failed: RECON_CAPTURE_MARK_FAILED_STATUSES,
  }),
  order_capture: Object.freeze({
    confirm: RECON_CAPTURE_CONFIRM_STATUSES,
    mark_failed: RECON_CAPTURE_MARK_FAILED_STATUSES,
  }),
  void: Object.freeze({
    confirm: RECON_VOID_CONFIRM_STATUSES,
    mark_failed: RECON_VOID_MARK_FAILED_STATUSES,
  }),
  order_void: Object.freeze({
    confirm: RECON_VOID_CONFIRM_STATUSES,
    mark_failed: RECON_VOID_MARK_FAILED_STATUSES,
  }),
  refund: Object.freeze({
    confirm: RESOLVED_BIND_CANDIDATE_STATUSES,
    bind_candidate: RESOLVED_BIND_CANDIDATE_STATUSES,
    mark_failed: RECON_REFUND_MARK_FAILED_STATUSES,
  }),
  refund_poll: Object.freeze({
    mark_failed: RECON_REFUND_MARK_FAILED_STATUSES,
  }),
  credit: Object.freeze({
    mark_failed: RECON_REFUND_MARK_FAILED_STATUSES,
  }),
  external_refund: Object.freeze({
    confirm: RESOLVED_BIND_CANDIDATE_STATUSES,
    mark_failed: RECON_REFUND_MARK_FAILED_STATUSES,
  }),
  confirm: Object.freeze({
    confirm: RECON_CHECKOUT_CONFIRM_WITH_AUTH_STATUSES,
    refund_or_void: RESOLVED_REFUND_OR_VOID_STATUSES,
    mark_failed: RECON_CHECKOUT_MARK_FAILED_STATUSES,
  }),
  payment: Object.freeze({
    confirm: RECON_CHECKOUT_CONFIRM_WITH_AUTH_STATUSES,
    mark_failed: RECON_CHECKOUT_MARK_FAILED_STATUSES,
  }),
  authorize: Object.freeze({
    confirm: RECON_CHECKOUT_CONFIRM_WITH_AUTH_STATUSES,
    mark_failed: RECON_CHECKOUT_MARK_FAILED_STATUSES,
  }),
  chargeMit: Object.freeze({
    confirm: RECON_CAPTURE_CONFIRM_STATUSES,
    mark_failed: RECON_CHECKOUT_MARK_FAILED_STATUSES,
  }),
});

function isAllowedResolvedProviderStatus(
  resolution: ReconciliationResolution,
  normalizedProviderStatus: string,
  operation?: string | null,
): boolean {
  if (!RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_RESOLUTION[resolution].has(normalizedProviderStatus)) {
    return false;
  }
  if (operation !== undefined && operation !== null) {
    if (!Object.hasOwn(RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION, operation)) {
      return false;
    }
    const opAllowlist = RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION[operation][resolution];
    return Boolean(opAllowlist && opAllowlist.has(normalizedProviderStatus));
  }
  return true;
}
const SETTLED_STATUSES = new Set([
  ...GENERIC_FINANCIAL_SETTLED_STATUSES, "executed", "applied", "active", "draft", "archived", "open", "closed",
  "cancelled", "canceled", "partially_refunded", "fulfilled", "unfulfilled", "approved", "declined",
]);
const WRAPPER_KEYS = new Set(["result", "data", "detail", "body", "outcome"]);
const REFUND_ENTITY_KEYS = new Set(["refund", "refunds", "legs"]);
const STRICT_FINANCIAL_KEYS = new Set([
  "refund", "refunds", "legs", "payment", "payments", "transaction", "transactions",
  "capture", "captures", "void", "voids",
]);
const ASYNC_ENTITY_KEYS = new Set([
  ...STRICT_FINANCIAL_KEYS, "operation", "operations", "job", "jobs", "transfer", "transfers",
  "settlement", "settlements", "allocation", "allocations", "return", "returns",
]);
const ORDER_ENTITY_KEYS = new Set(["order", "orders"]);
const NON_EMPTY_ID_KEYS = new Set(["id", "requestId", "operationId", "auditId", "deletedId"]);
const SUCCESS_PAYLOAD_KEYS = new Set([
  "id", "requestId", "operationId", "auditId", "version", "digest", "deletedId", "deletedIds", "count", "revokedCount",
  "data", "result", "order", "orders", "refund", "refunds", "payment", "payments", "transaction", "transactions",
  "product", "products", "variant", "variants", "collection", "collections", "customer", "customers",
  "discount", "discounts", "giftCard", "gift_card", "fulfillment", "fulfillments", "return", "returns",
  "draftOrder", "draft_order", "inventory", "level", "levels", "location", "locations",
  "page", "blog", "article", "menu", "redirect", "metafield", "metafields", "metaobject", "file", "files",
  "webhook", "subscription", "contract", "draft", "shop", "settings", "theme", "blocks", "filters",
  "policy", "policies", "market", "markets", "channel", "zone", "rate", "rates", "profile", "package",
  "label", "shipment", "transfer", "purchaseOrder", "segment", "savedSearch", "pixel", "function",
  "validation", "transform", "customization", "bundle", "asset", "grant", "run", "job", "approval",
  "comment", "tag", "tags", "translations", "entries", "entry", "balance", "credit", "debit", "schedule", "paymentSchedule",
  "checkout", "checkoutLink", "link", "session", "url", "domain", "key", "keys", "app", "installation",
  "preference", "report", "plan", "rules", "items", "rows", "nodes", "edges", "changes",
  "code", "codes", "line", "lines", "address", "addresses", "handle", "title",
]);

const ISO_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const m = ISO_TIMESTAMP_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    return false;
  }
  return Number.isFinite(Date.parse(value));
}

function isCanonicalNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value === value.trim();
}

function lowerString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function isReconciliationResolution(value: string): value is ReconciliationResolution {
  return (RECONCILIATION_RESOLUTIONS as readonly string[]).includes(value);
}

type FinancialActionKind = "capture" | "void" | "refund" | "collect_balance" | "reconciliation" | "order_cancel";

function financialActionKindOf(action: string): FinancialActionKind | null {
  if (action === "cm.orders.capture" || action === "cm.payment.capture" || action === "commerce_order_capture") return "capture";
  if (action === "cm.orders.void" || action === "cm.payment.void" || action === "commerce_order_void") return "void";
  if (action === "cm.payment.refund" || action === "commerce_order_refund" || /\.refund$/.test(action)) return "refund";
  if (
    action === "cm.order.collect_balance"
    || action === "cm.orders.collect_balance"
    || action === "cm_order_collect_balance"
    || action === "commerce_order_collect_balance"
    || /(?:^|[._])collect_balance$/.test(action)
  ) return "collect_balance";
  if (action === "cm.payment.reconciliation_resolve" || action === "commerce_reconciliation_resolve") return "reconciliation";
  if (action === "cm.order.cancel") return "order_cancel";
  return null;
}

function allowedFinancialStatusesFor(action: string): ReadonlySet<string> {
  switch (financialActionKindOf(action)) {
    case "capture": return CAPTURE_POSITIVE_STATUSES;
    case "void": return VOID_POSITIVE_STATUSES;
    case "refund": return REFUND_POSITIVE_STATUSES;
    default: return GENERIC_FINANCIAL_SETTLED_STATUSES;
  }
}

const isCancelAction = (action: string): boolean => /\.(cancel|transfer_cancel)$/.test(action);
const isDeclineAction = (action: string): boolean => /\.(decline|reject_request|reject_cancellation_request)$/.test(action);
const isReconciliationResolveAction = (action: string): boolean => financialActionKindOf(action) === "reconciliation";
const isCaptureAction = (action: string): boolean => financialActionKindOf(action) === "capture";
const isVoidAction = (action: string): boolean => financialActionKindOf(action) === "void";
const isMoneyMovingApprovalAction = (action: string): boolean => {
  const kind = financialActionKindOf(action);
  return kind === "capture" || kind === "void" || kind === "refund" || kind === "collect_balance" || kind === "reconciliation";
};

type ScanContext = "root" | "wrapper" | "financial" | "async" | "order" | "other";

type PayloadScan = {
  refused: string | null;
  pending: string | null;
  uncertain: string | null;
};

function childContextOf(parent: ScanContext, key: string): ScanContext {
  if (WRAPPER_KEYS.has(key)) return "wrapper";
  if (STRICT_FINANCIAL_KEYS.has(key)) return "financial";
  if (ASYNC_ENTITY_KEYS.has(key)) return "async";
  if (ORDER_ENTITY_KEYS.has(key)) return "order";
  // GraphQL / RPC wrappers inside `data` or `result` (e.g. `data.refundCreate`, `result.orderCancel`).
  if (parent === "wrapper") return "wrapper";
  return "other";
}

function scanPayload(root: Record<string, unknown>, action: string): PayloadScan {
  const out: PayloadScan = { refused: null, pending: null, uncertain: null };
  const visited = new WeakSet<object>();
  const cancelAction = isCancelAction(action);
  const declineAction = isDeclineAction(action);
  const reconAction = isReconciliationResolveAction(action);
  const captureOrVoidAction = isCaptureAction(action) || isVoidAction(action);
  const allowedFinancial = allowedFinancialStatusesFor(action);

  const noteRefused = (reason: string) => { if (!out.refused) out.refused = reason; };
  const notePending = (reason: string) => { if (!out.pending) out.pending = reason; };
  const noteUncertain = (reason: string) => { if (!out.uncertain) out.uncertain = reason; };

  const inspectStatusValue = (raw: unknown, fieldPath: string, ctx: ScanContext, isResolutionStatus: boolean) => {
    const value = lowerString(raw);
    if (!value) return;
    if (FAILED_STATUSES.has(value)) {
      noteRefused(`${fieldPath}=${value}`);
      return;
    }
    if (DECLINED_STATUSES.has(value)) {
      if (ctx === "financial" || !declineAction) noteRefused(`${fieldPath}=${value}`);
      return;
    }
    if (CANCELLED_STATUSES.has(value)) {
      if (ctx === "financial" || (!cancelAction && ctx !== "order" && ctx !== "other")) {
        noteRefused(`${fieldPath}=${value}`);
      }
      return;
    }
    if (PENDING_STATUSES.has(value)) {
      notePending(`${fieldPath}=${value}`);
      return;
    }
    if (value === "unknown") {
      noteUncertain(`${fieldPath}=unknown`);
      return;
    }
    if (isResolutionStatus && value !== "resolved") {
      noteUncertain(`${fieldPath}=${value}`);
    }
  };

  const visit = (value: unknown, ctx: ScanContext, path: string, depth: number) => {
    if (depth > 10 || value === null || typeof value !== "object") return;
    if (visited.has(value)) return;
    visited.add(value);

    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        visit(value[i], ctx, `${path}[${i}]`, depth + 1);
      }
      return;
    }

    const obj = value as Record<string, unknown>;
    const prefix = path ? `${path}.` : "";

    if (obj.ok === false) noteRefused(`${prefix}ok=false`);
    if (obj.success === false) noteRefused(`${prefix}success=false`);
    if (obj.applied === false) noteRefused(`${prefix}applied=false`);

    if (
      obj.error !== undefined && obj.error !== null && obj.error !== false
      && (typeof obj.error !== "string" || obj.error.trim().length > 0)
    ) {
      noteRefused(`${prefix}error`);
    }
    if (Array.isArray(obj.errors) && obj.errors.length > 0) noteRefused(`${prefix}errors`);
    if (Array.isArray(obj.userErrors) && obj.userErrors.length > 0) noteRefused(`${prefix}userErrors`);
    if (obj.unknown === true) noteUncertain(`${prefix}unknown=true`);

    // Embedded HTTP response envelope (e.g., approval outcome detail `{ status: 202, body: ... }`).
    if (typeof obj.status === "number" && (ctx === "wrapper" || "body" in obj)) {
      if (obj.status === 202) notePending(`${prefix}status=202`);
      else if (obj.status >= 500 || obj.status === 408) noteUncertain(`${prefix}status=${obj.status}`);
      else if (obj.status >= 400) noteRefused(`${prefix}status=${obj.status}`);
    }

    if ("resolutionStatus" in obj) {
      inspectStatusValue(obj.resolutionStatus, `${prefix}resolutionStatus`, ctx, true);
    }

    if (ctx === "root" || ctx === "wrapper" || ctx === "financial" || ctx === "async") {
      inspectStatusValue(obj.status, `${prefix}status`, ctx, false);
      inspectStatusValue(obj.state, `${prefix}state`, ctx, false);
      if ((ctx === "root" || ctx === "wrapper") && typeof obj.outcome === "string") {
        inspectStatusValue(obj.outcome, `${prefix}outcome`, ctx, false);
      }
    } else if (ctx === "order") {
      const orderStatus = lowerString(obj.status);
      if (orderStatus && FAILED_STATUSES.has(orderStatus)) noteRefused(`${prefix}status=${orderStatus}`);
      if (orderStatus === "unknown") noteUncertain(`${prefix}status=unknown`);
      if (captureOrVoidAction) {
        inspectStatusValue(obj.financialStatus, `${prefix}financialStatus`, "financial", false);
      }
    }

    if (obj.resolved === false) notePending(`${prefix}resolved=false`);
    if (obj.checkoutReleased === false) notePending(`${prefix}checkoutReleased=false`);
    if (reconAction && typeof obj.nextDueAt === "string" && obj.nextDueAt.trim().length > 0) {
      notePending(`${prefix}nextDueAt=${obj.nextDueAt.trim()}`);
    }

    if (ctx === "financial") {
      const entityState = lowerString(obj.state);
      if (entityState && !allowedFinancial.has(entityState) && !FAILED_STATUSES.has(entityState)
        && !CANCELLED_STATUSES.has(entityState) && !DECLINED_STATUSES.has(entityState) && !PENDING_STATUSES.has(entityState)) {
        noteUncertain(`${prefix}state=${entityState}`);
      }
      if (obj.status === null) {
        noteUncertain(`${prefix}status=null`);
      } else {
        const entityStatus = lowerString(obj.status);
        if (!entityStatus) {
          noteUncertain(`${prefix}status=missing`);
        } else if (
          !allowedFinancial.has(entityStatus) && !FAILED_STATUSES.has(entityStatus)
          && !CANCELLED_STATUSES.has(entityStatus) && !DECLINED_STATUSES.has(entityStatus) && !PENDING_STATUSES.has(entityStatus)
        ) {
          noteUncertain(`${prefix}status=${entityStatus}`);
        }
      }
    }

    for (const [key, child] of Object.entries(obj)) {
      if (child !== null && typeof child === "object") {
        visit(child, childContextOf(ctx, key), path ? `${path}.${key}` : key, depth + 1);
      }
    }
  };

  visit(root, "root", "", 0);
  return out;
}

function conflictCodeOf(body: Record<string, unknown>): string | null {
  for (const candidate of [lowerString(body.code), lowerString(body.error)]) {
    if (candidate && UNCERTAIN_CONFLICT_CODES.has(candidate)) return candidate;
  }
  return null;
}

function wrapperObjectsOf(root: Record<string, unknown>): Record<string, unknown>[] {
  const containers: Record<string, unknown>[] = [];
  const visited = new WeakSet<object>();
  const walk = (obj: Record<string, unknown>, depth: number) => {
    if (depth > 4 || visited.has(obj)) return;
    visited.add(obj);
    containers.push(obj);
    for (const key of WRAPPER_KEYS) {
      const child = obj[key];
      if (isPlainObject(child)) walk(child, depth + 1);
    }
    for (const key of ["data", "result"] as const) {
      const wrapped = obj[key];
      if (!isPlainObject(wrapped)) continue;
      for (const nested of Object.values(wrapped)) {
        if (isPlainObject(nested)) walk(nested, depth + 1);
      }
    }
  };
  walk(root, 0);
  return containers;
}

function entityIdOf(obj: Record<string, unknown>, extraKeys: readonly string[] = []): string | null {
  for (const key of ["id", ...extraKeys]) {
    const id = nonEmptyString(obj[key]);
    if (id) return id;
  }
  return null;
}

type ReconciliationWireClassification =
  | { kind: "resolved" }
  | { kind: "pending"; reason: string }
  | { kind: "refused"; reason: string }
  | { kind: "invalid"; reason: string; contradictory: boolean };

function reconciliationContradictions(fields: {
  resolved: boolean | null;
  resolutionStatus: string | null;
  resolution: string | null;
  operation?: string | null;
  provider?: string | null;
  state: string | null;
  providerStatus: string | null;
  nextDueAt: unknown;
  checkoutReleased: boolean | undefined;
}): string[] {
  const { resolved, resolutionStatus, resolution, operation, provider, state, providerStatus, nextDueAt, checkoutReleased } = fields;
  const hasValidNextDueAt = isValidIsoTimestamp(nextDueAt);
  const contradictions: string[] = [];
  if (nextDueAt !== null && nextDueAt !== undefined && !hasValidNextDueAt) {
    contradictions.push(`invalid nextDueAt=${String(nextDueAt)}`);
  }
  if (provider !== undefined && provider !== null && !KNOWN_RECONCILIATION_PROVIDERS.has(provider)) {
    contradictions.push(`unknown provider=${provider}`);
  }
  if (
    resolution === "bind_candidate"
    && (provider === undefined || provider === null || !RECON_BIND_CANDIDATE_PROVIDERS.has(provider))
  ) {
    contradictions.push(`bind_candidate is only allowed for paypal/braintree (got provider=${provider ?? "missing"})`);
  }
  if (operation !== undefined && operation !== null) {
    if (!Object.hasOwn(RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION, operation)) {
      contradictions.push(`unknown operation=${operation}`);
    } else if (resolution !== null && isReconciliationResolution(resolution)) {
      if (!RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION[operation][resolution]) {
        contradictions.push(`resolution=${resolution} is not allowed for operation=${operation}`);
      } else if (
        provider !== undefined
        && provider !== null
        && KNOWN_RECONCILIATION_PROVIDERS.has(provider)
        && !allowedResolutionsForReconciliation(provider, operation).includes(resolution)
      ) {
        contradictions.push(`resolution=${resolution} is not allowed for provider=${provider} operation=${operation}`);
      }
    }
  }
  if (resolved === true) {
    if (resolutionStatus !== "resolved") contradictions.push(`resolved=true with resolutionStatus=${resolutionStatus ?? "missing"}`);
    if (nextDueAt !== null) contradictions.push(`resolved=true with nextDueAt=${String(nextDueAt)}`);
    if (checkoutReleased === false) contradictions.push("resolved=true with checkoutReleased=false");
    if (!state || !RECONCILIATION_RESOLVED_STATES.has(state)) {
      contradictions.push(`resolved=true with state=${state ?? "missing"}`);
    } else if (resolution !== null && isReconciliationResolution(resolution)) {
      const expectedState = RESOLVED_STATE_BY_RESOLUTION[resolution];
      if (state !== expectedState) {
        contradictions.push(`resolved=true with state=${state} (expected ${expectedState} for resolution=${resolution})`);
      }
    }
    if (providerStatus === null) {
      contradictions.push("resolved=true with missing providerStatus");
    } else if (
      resolution !== null
      && isReconciliationResolution(resolution)
      && !isAllowedResolvedProviderStatus(resolution, providerStatus, operation)
    ) {
      contradictions.push(
        `resolved=true with disallowed providerStatus=${providerStatus} for resolution=${resolution}${operation ? ` (operation=${operation})` : ""}`,
      );
    }
  } else if (resolved === false) {
    if (resolutionStatus === "resolved") {
      contradictions.push("resolved=false with resolutionStatus=resolved");
    }
    if (state === "confirmed" || state === "refused") {
      contradictions.push(`resolved=false with terminal state=${state}`);
    }
    switch (resolutionStatus) {
      case "ownership_bound_pending":
      case "provider_pending":
        if (state !== "reconciling") {
          contradictions.push(`resolutionStatus=${resolutionStatus} requires state=reconciling (got ${state ?? "missing"})`);
        }
        if (!hasValidNextDueAt) {
          contradictions.push(`resolutionStatus=${resolutionStatus} requires valid ISO nextDueAt`);
        }
        break;
      case "checkout_release_pending":
        if (state !== "reconciling") {
          contradictions.push(`resolutionStatus=checkout_release_pending requires state=reconciling (got ${state ?? "missing"})`);
        }
        if (!hasValidNextDueAt) {
          contradictions.push("resolutionStatus=checkout_release_pending requires valid ISO nextDueAt");
        }
        if (checkoutReleased !== false) {
          contradictions.push("resolutionStatus=checkout_release_pending requires checkoutReleased=false");
        }
        break;
      case "provider_failed":
        if (state !== "needs_manual_resolution") {
          contradictions.push(`resolutionStatus=provider_failed requires state=needs_manual_resolution (got ${state ?? "missing"})`);
        }
        if (nextDueAt !== null) {
          contradictions.push(`resolutionStatus=provider_failed requires nextDueAt=null (got ${String(nextDueAt)})`);
        }
        break;
      case "local_settlement_pending":
        if (state !== "reconciling" && state !== "needs_manual_resolution") {
          contradictions.push(`resolutionStatus=local_settlement_pending requires state=reconciling|needs_manual_resolution (got ${state ?? "missing"})`);
        } else if (state === "reconciling" && !hasValidNextDueAt) {
          contradictions.push("resolutionStatus=local_settlement_pending with state=reconciling requires valid ISO nextDueAt");
        } else if (state === "needs_manual_resolution" && nextDueAt !== null) {
          contradictions.push(`resolutionStatus=local_settlement_pending with state=needs_manual_resolution requires nextDueAt=null (got ${String(nextDueAt)})`);
        }
        break;
    }
  } else if (checkoutReleased === false && resolutionStatus === "resolved") {
    contradictions.push("checkoutReleased=false with resolutionStatus=resolved");
  }
  return contradictions;
}

const RECON_FAILURE_STATUS_OR_OUTCOME: ReadonlySet<string> = new Set([
  "failed",
  "error",
  "refused",
  "declined",
  "rejected",
  "denied",
  "cancelled",
  "canceled",
  "expired",
  "provider_failed",
  "payment_failed",
  "settlement_declined",
  "processor_declined",
  "gateway_rejected",
  "authorization_expired",
]);

const RECON_CONTRADICTORY_STATUS_OR_OUTCOME: ReadonlySet<string> = new Set([
  "pending",
  "processing",
  "unknown",
  "uncertain",
  "requires_action",
  "requires_confirmation",
  "requires_capture",
  "requires_payment_method",
  "requires_review",
  "pending_approval",
  "needs_approval",
  "approved",
  "reconciling",
  "needs_manual_resolution",
  "queued",
  "in_progress",
  "submitted",
  "submitted_for_settlement",
  "settling",
  "settlement_pending",
  "pending_settlement",
  "pending_provider",
  "ownership_bound_pending",
  "provider_pending",
  "local_settlement_pending",
  "checkout_release_pending",
  "action",
  "authorizing",
  "open",
  "due",
  "unpaid",
  "overdue",
]);

const RECON_POSITIVE_STATUS_OR_OUTCOME: ReadonlySet<string> = new Set([
  "resolved",
  "confirmed",
  "applied",
  "succeeded",
  "paid",
  "completed",
  "settled",
  "captured",
]);

const RECON_APPROVAL_PENDING_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "pending_approval",
  "needs_approval",
  "required",
]);

function isNonEmptyEnvelopeErrorValue(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === "string") return value.trim().length > 0;
  return true;
}

function hasEnvelopeErrorList(value: unknown): boolean {
  return Array.isArray(value) ? value.length > 0 : isNonEmptyEnvelopeErrorValue(value);
}

function hasReconciliationEnvelopeError(rec: Record<string, unknown>): boolean {
  const visited = new WeakSet<object>();
  const walk = (value: unknown, depth: number): boolean => {
    if (depth > 5 || value === null || typeof value !== "object") return false;
    if (visited.has(value)) return false;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        if (walk(item, depth + 1)) return true;
      }
      return false;
    }
    const obj = value as Record<string, unknown>;
    if (obj.ok === false || obj.success === false || obj.applied === false) return true;
    if (isNonEmptyEnvelopeErrorValue(obj.error)) return true;
    if (hasEnvelopeErrorList(obj.errors)) return true;
    if (hasEnvelopeErrorList(obj.userErrors)) return true;
    if (isNonEmptyEnvelopeErrorValue(obj.errorMessage)) return true;
    if (isNonEmptyEnvelopeErrorValue(obj.failureReason)) return true;
    for (const child of Object.values(obj)) {
      if (child !== null && typeof child === "object" && walk(child, depth + 1)) {
        return true;
      }
    }
    return false;
  };
  return walk(rec, 0);
}

function inspectReconciliationEnvelope(rec: Record<string, unknown>): "none" | "envelope_error" | "contradiction" {
  const visited = new WeakSet<object>();
  let sawEnvelopeError = false;
  let sawContradiction = false;
  const rootResolved = rec.resolved === true;
  const rootUnresolved = rec.resolved === false;

  const walk = (value: unknown, depth: number): void => {
    if (sawEnvelopeError || depth > 5 || value === null || typeof value !== "object") return;
    if (visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item, depth + 1);
        if (sawEnvelopeError) return;
      }
      return;
    }
    const obj = value as Record<string, unknown>;
    if (
      obj.ok === false
      || obj.success === false
      || obj.applied === false
      || obj.failed === true
      || obj.refused === true
      || obj.declined === true
      || obj.rejected === true
      || isNonEmptyEnvelopeErrorValue(obj.error)
      || hasEnvelopeErrorList(obj.errors)
      || hasEnvelopeErrorList(obj.userErrors)
      || isNonEmptyEnvelopeErrorValue(obj.errorMessage)
      || isNonEmptyEnvelopeErrorValue(obj.failureReason)
    ) {
      sawEnvelopeError = true;
      return;
    }
    if (
      obj.unknown === true
      || obj.uncertain === true
      || obj.requiresApproval === true
      || obj.approvalRequired === true
      || (typeof obj.approvalId === "string" && obj.approvalId.trim().length > 0)
      || ((rootResolved || obj.resolved === true) && obj.pending === true)
      || (rootResolved && obj.resolved === false)
      || (rootUnresolved && obj.resolved === true)
    ) {
      sawContradiction = true;
    }
    if (isPlainObject(obj.approval)) {
      const appr = obj.approval;
      const apprStatus = typeof appr.status === "string" ? appr.status.trim().toLowerCase() : null;
      if (
        (typeof appr.id === "string" && appr.id.trim().length > 0)
        || (typeof appr.approvalId === "string" && appr.approvalId.trim().length > 0)
        || appr.required === true
        || appr.approvalRequired === true
        || appr.requiresApproval === true
        || (apprStatus !== null && RECON_APPROVAL_PENDING_STATUSES.has(apprStatus))
      ) {
        sawContradiction = true;
      }
    }
    for (const key of ["status", "outcome"] as const) {
      if (!(key in obj) || obj[key] === undefined || obj[key] === null) continue;
      const raw = obj[key];
      if (typeof raw === "string") {
        const norm = raw.trim().toLowerCase();
        if (RECON_FAILURE_STATUS_OR_OUTCOME.has(norm)) {
          sawEnvelopeError = true;
          return;
        }
        if (
          RECON_CONTRADICTORY_STATUS_OR_OUTCOME.has(norm)
          || (rootUnresolved && RECON_POSITIVE_STATUS_OR_OUTCOME.has(norm))
        ) {
          sawContradiction = true;
        }
      } else if (key === "status" && typeof raw === "number") {
        if (raw >= 400 && raw < 500 && raw !== 408) {
          sawEnvelopeError = true;
          return;
        }
        if (raw >= 500 || raw === 408 || raw === 202 || raw < 200 || raw >= 300) {
          sawContradiction = true;
        }
      }
    }
    for (const child of Object.values(obj)) {
      if (child !== null && typeof child === "object") {
        walk(child, depth + 1);
        if (sawEnvelopeError) return;
      }
    }
  };

  walk(rec, 0);
  if (sawEnvelopeError) return "envelope_error";
  if (sawContradiction) return "contradiction";
  return "none";
}

function classifyReconciliationWire(
  body: Record<string, unknown>,
  requestContext?: WriteRequestContext,
): ReconciliationWireClassification {
  const envelope = inspectReconciliationEnvelope(body);
  if (envelope === "envelope_error") {
    return { kind: "refused", reason: "reconciliation response contains error" };
  }
  if (envelope === "contradiction") {
    return {
      kind: "invalid",
      contradictory: true,
      reason: "contradictory reconciliation response (contradictory execution flag, approval metadata, or status/outcome)",
    };
  }

  const missingOrInvalid: string[] = [];
  if (body.ok !== true) missingOrInvalid.push("ok=true");
  const operationId = isCanonicalNonEmptyString(body.operationId) ? body.operationId : null;
  if (!operationId) missingOrInvalid.push("operationId");
  const resolution = typeof body.resolution === "string" ? body.resolution : null;
  if (!resolution || !isReconciliationResolution(resolution)) {
    missingOrInvalid.push(`resolution=${resolution ?? "missing"}`);
  }
  const state = typeof body.state === "string" ? body.state : null;
  const nonTerminalResolvedState = body.resolved === true && state !== null && RECONCILIATION_NON_TERMINAL_STATES.has(state);
  if (!nonTerminalResolvedState && (!state || !RECONCILIATION_RESULT_STATES.has(state))) {
    missingOrInvalid.push(`state=${state ?? "missing"}`);
  }
  const resolutionStatus = typeof body.resolutionStatus === "string" ? body.resolutionStatus : null;
  if (!resolutionStatus || !RECONCILIATION_RESOLUTION_STATUSES.has(resolutionStatus)) {
    missingOrInvalid.push(`resolutionStatus=${resolutionStatus ?? "missing"}`);
  }
  if (typeof body.resolved !== "boolean") missingOrInvalid.push("resolved (boolean)");
  if (!("providerStatus" in body) || (body.providerStatus !== null && !isCanonicalNonEmptyString(body.providerStatus))) {
    missingOrInvalid.push("providerStatus");
  }
  if (!("nextDueAt" in body) || (body.nextDueAt !== null && !isValidIsoTimestamp(body.nextDueAt))) {
    missingOrInvalid.push("nextDueAt");
  }
  if ("checkoutReleased" in body && body.checkoutReleased !== undefined && typeof body.checkoutReleased !== "boolean") {
    missingOrInvalid.push("checkoutReleased");
  }
  if ("operation" in body && body.operation !== undefined && (typeof body.operation !== "string" || !Object.hasOwn(RESOLVED_PROVIDER_STATUS_ALLOWLIST_BY_OPERATION, body.operation))) {
    missingOrInvalid.push("operation");
  }
  if ("provider" in body && body.provider !== undefined && (typeof body.provider !== "string" || !KNOWN_RECONCILIATION_PROVIDERS.has(body.provider))) {
    missingOrInvalid.push("provider");
  }
  if (missingOrInvalid.length > 0) {
    return { kind: "invalid", contradictory: false, reason: `invalid reconciliation response (${missingOrInvalid.join(", ")})` };
  }

  const resolved = body.resolved as boolean;
  const providerStatus = body.providerStatus === null ? null : (body.providerStatus as string).toLowerCase();
  const nextDueAt = body.nextDueAt as string | null;
  const checkoutReleased = body.checkoutReleased as boolean | undefined;
  const operation = typeof body.operation === "string" ? body.operation : null;
  const provider = typeof body.provider === "string" ? body.provider : null;

  const expectedOperationId = nonEmptyString(requestContext?.operationId);
  const expectedResolution = nonEmptyString(requestContext?.resolution);
  const identityContradictions: string[] = [];
  if (expectedOperationId && operationId !== expectedOperationId) {
    identityContradictions.push(`operationId=${operationId} does not match requested operationId=${expectedOperationId}`);
  }
  if (expectedResolution && resolution !== expectedResolution) {
    identityContradictions.push(`resolution=${resolution} does not match requested resolution=${expectedResolution}`);
  }

  const contradictions = [
    ...identityContradictions,
    ...reconciliationContradictions({
      resolved,
      resolutionStatus,
      resolution,
      operation,
      provider,
      state,
      providerStatus,
      nextDueAt,
      checkoutReleased,
    }),
  ];
  if (contradictions.length > 0) {
    return { kind: "invalid", contradictory: true, reason: `contradictory reconciliation response (${contradictions.join("; ")})` };
  }

  if (resolutionStatus === "provider_failed") {
    return { kind: "refused", reason: "resolutionStatus=provider_failed" };
  }
  if (!resolved) {
    return { kind: "pending", reason: `resolutionStatus=${resolutionStatus}` };
  }
  return { kind: "resolved" };
}

function refundLegIdOf(entity: Record<string, unknown>): string | null {
  if ("refundId" in entity) return nonEmptyString(entity.refundId);
  return entityIdOf(entity, ["refundId", "providerRefundId"]);
}

function refundLegIntegrityProblem(body: Record<string, unknown>): string | null {
  const containers = wrapperObjectsOf(body);
  const observedStatusById = new Map<string, string | null>();
  const legLists: { path: string; ids: Set<string> }[] = [];

  const inspectList = (path: string, rawList: unknown): string | null => {
    if (!Array.isArray(rawList) || rawList.length === 0) return null;
    const seen = new Set<string>();
    for (let i = 0; i < rawList.length; i++) {
      const item = rawList[i];
      if (!isPlainObject(item)) continue;
      const id = refundLegIdOf(item);
      if (!id) continue;
      if (seen.has(id)) return `duplicate refundId "${id}" in ${path}`;
      seen.add(id);
      const status = lowerString(item.status);
      if (observedStatusById.has(id) && observedStatusById.get(id) !== status) {
        return `contradictory status for refundId "${id}"`;
      }
      observedStatusById.set(id, status);
    }
    legLists.push({ path, ids: seen });
    return null;
  };

  for (const c of containers) {
    if (isPlainObject(c.refund)) {
      const topStatus = lowerString(c.status);
      const refundStatus = lowerString(c.refund.status);
      if (topStatus && refundStatus && topStatus !== refundStatus) {
        const isTerminalFailure = (st: string) =>
          FAILED_STATUSES.has(st) || CANCELLED_STATUSES.has(st) || DECLINED_STATUSES.has(st);
        if (!isTerminalFailure(topStatus) && !isTerminalFailure(refundStatus)) {
          return `contradictory status "${topStatus}" vs refund.status "${refundStatus}"`;
        }
      }
    }
    for (const key of ["legs", "refunds"] as const) {
      if (!(key in c)) continue;
      const err = inspectList(key, c[key]);
      if (err) return err;
    }
    if (isPlainObject(c.refund) && "legs" in c.refund) {
      const err = inspectList("refund.legs", c.refund.legs);
      if (err) return err;
    }
  }

  if (legLists.length > 1) {
    const first = legLists[0];
    for (let i = 1; i < legLists.length; i++) {
      const cur = legLists[i];
      if (cur.ids.size !== first.ids.size || [...first.ids].some((id) => !cur.ids.has(id))) {
        return `inconsistent refund leg ids between ${first.path} and ${cur.path}`;
      }
    }
  }

  return null;
}

function checkRefundPositiveProof(body: Record<string, unknown>): string | null {
  const containers = wrapperObjectsOf(body);
  const refundEntities: { path: string; entity: Record<string, unknown> }[] = [];
  const declaredIds = new Set<string>();
  const declaredSets: Set<string>[] = [];
  const legLists: { path: string; ids: Set<string> }[] = [];
  const observedStatusById = new Map<string, string | null>();
  const singleRefundIds = new Set<string>();

  const collectDeclared = (path: string, rawIds: unknown): string | null => {
    if (!Array.isArray(rawIds) || rawIds.length === 0) return `${path} is empty or invalid`;
    const perSource = new Set<string>();
    for (let i = 0; i < rawIds.length; i++) {
      const id = nonEmptyString(rawIds[i]);
      if (!id) return `${path}[${i}] is empty or invalid`;
      if (perSource.has(id)) return `duplicate refundId "${id}" in ${path}`;
      perSource.add(id);
      declaredIds.add(id);
    }
    declaredSets.push(perSource);
    return null;
  };

  const collectLegList = (path: string, rawList: unknown): string | null => {
    if (!Array.isArray(rawList) || rawList.length === 0) return `${path} is empty or invalid`;
    const seen = new Set<string>();
    for (let i = 0; i < rawList.length; i++) {
      const item = rawList[i];
      if (!isPlainObject(item)) return `${path}[${i}] is not an object`;
      const id = refundLegIdOf(item);
      if (!id) return `${path}[${i}].refundId is missing`;
      if (seen.has(id)) return `duplicate refundId "${id}" in ${path}`;
      seen.add(id);
      const status = lowerString(item.status);
      if (observedStatusById.has(id) && observedStatusById.get(id) !== status) {
        return `contradictory status for refundId "${id}"`;
      }
      observedStatusById.set(id, status);
      refundEntities.push({ path: `${path}[${i}]`, entity: item });
    }
    legLists.push({ path, ids: seen });
    return null;
  };

  for (const c of containers) {
    if ("refundIds" in c) {
      const err = collectDeclared("refundIds", c.refundIds);
      if (err) return err;
    }
    for (const key of REFUND_ENTITY_KEYS) {
      if (!(key in c)) continue;
      const val = c[key];
      if (val === null || val === undefined) return `${key} is null`;
      if (key === "legs" || key === "refunds") {
        const err = collectLegList(key, val);
        if (err) return err;
      } else if (isPlainObject(val)) {
        refundEntities.push({ path: key, entity: val });
        const refundId = refundLegIdOf(val);
        if (refundId) singleRefundIds.add(refundId);
        if ("refundIds" in val) {
          const err = collectDeclared(`${key}.refundIds`, val.refundIds);
          if (err) return err;
        }
        if ("legs" in val) {
          const err = collectLegList(`${key}.legs`, val.legs);
          if (err) return err;
        }
      } else {
        return `${key} is not an object`;
      }
    }
  }

  if (declaredSets.length > 1) {
    const first = declaredSets[0];
    for (let i = 1; i < declaredSets.length; i++) {
      if (declaredSets[i].size !== first.size || [...first].some((id) => !declaredSets[i].has(id))) {
        return "inconsistent declared refundIds";
      }
    }
  }

  if (legLists.length > 1) {
    const first = legLists[0];
    for (let i = 1; i < legLists.length; i++) {
      const cur = legLists[i];
      if (cur.ids.size !== first.ids.size || [...first.ids].some((id) => !cur.ids.has(id))) {
        return `inconsistent refund leg ids between ${first.path} and ${cur.path}`;
      }
    }
  }

  if (declaredIds.size > 0) {
    if (legLists.length > 0) {
      for (const { path, ids } of legLists) {
        for (const declaredId of declaredIds) {
          if (!ids.has(declaredId)) {
            return `missing declared refundId "${declaredId}" in ${path}`;
          }
        }
        for (const id of ids) {
          if (!declaredIds.has(id)) {
            return `unexpected refundId "${id}" in ${path} not declared in refundIds`;
          }
        }
      }
    } else {
      for (const declaredId of declaredIds) {
        if (!singleRefundIds.has(declaredId)) {
          return `missing declared refundId "${declaredId}"`;
        }
      }
    }
  }

  if (refundEntities.length > 0) {
    for (const { path, entity } of refundEntities) {
      const id = refundLegIdOf(entity);
      if (!id) return `${path}.id is missing`;
      const status = lowerString(entity.status);
      if (!status || !REFUND_POSITIVE_STATUSES.has(status)) {
        return `${path}.status=${status ?? "missing"} (expected succeeded)`;
      }
    }
    return null;
  }

  const topId = entityIdOf(body, ["refundId", "providerRefundId"]);
  const topStatus = lowerString(body.status);
  if (topId && topStatus && REFUND_POSITIVE_STATUSES.has(topStatus)) return null;
  return "missing succeeded refund entity";
}

function scheduleEntryIdOf(obj: Record<string, unknown>): { id: string | null; error: string | null } {
  const hasIdKey = "id" in obj;
  const hasScheduleIdKey = "scheduleId" in obj;
  const idVal = hasIdKey ? nonEmptyString(obj.id) : null;
  const schedVal = hasScheduleIdKey ? nonEmptyString(obj.scheduleId) : null;
  if (hasIdKey && idVal === null) return { id: null, error: "schedule.id is missing" };
  if (hasScheduleIdKey && schedVal === null) return { id: null, error: "schedule.scheduleId is missing" };
  if (idVal !== null && schedVal !== null && idVal !== schedVal) {
    return { id: null, error: `contradictory schedule.id="${idVal}" vs schedule.scheduleId="${schedVal}"` };
  }
  const id = idVal ?? schedVal;
  return id ? { id, error: null } : { id: null, error: "schedule.id is missing" };
}

const BALANCE_WRAPPER_KEYS: ReadonlySet<string> = new Set([
  "data",
  "result",
  "payload",
  "response",
  "body",
  "detail",
  "outcome",
  "collection",
  "balanceCollection",
  "paymentCollection",
  "payment",
]);

const BALANCE_RECURSIVE_ENVELOPE_KEYS = [
  "data",
  "result",
  "payload",
  "response",
  "body",
  "detail",
] as const;

const BALANCE_NON_WRAPPER_CHILD_KEYS: ReadonlySet<string> = new Set([
  "order",
  "orders",
  "schedule",
  "paymentSchedule",
  "schedules",
  "paymentSchedules",
  "error",
  "errors",
  "userErrors",
]);

const BALANCE_COLLECTION_STATUS_KEYS = [
  "outcome",
  "status",
  "state",
  "collectionStatus",
  "paymentStatus",
] as const;

const BALANCE_FAILURE_STATUSES: ReadonlySet<string> = new Set([
  "failed",
  "declined",
  "error",
  "refused",
  "rejected",
  "denied",
  "canceled",
  "cancelled",
  "expired",
  "provider_failed",
  "settlement_declined",
  "processor_declined",
  "gateway_rejected",
  "authorization_expired",
  "payment_failed",
]);

const BALANCE_PENDING_STATUSES: ReadonlySet<string> = new Set([
  "processing",
  "pending",
  "requires_action",
  "requires_confirmation",
  "requires_capture",
  "requires_payment_method",
  "authorized",
  "open",
  "scheduled",
  "due",
  "unpaid",
  "queued",
  "reconciling",
  "accepted",
  "in_progress",
  "submitted",
  "submitted_for_settlement",
  "settling",
  "settlement_pending",
  "authorizing",
  "pending_provider",
  "pending_settlement",
  "pendingsettlement",
  "capturedpendingsettlement",
  "pending_approval",
  "needs_manual_resolution",
  "ownership_bound_pending",
  "provider_pending",
  "local_settlement_pending",
  "checkout_release_pending",
  "action",
]);

function balanceContainersOf(root: Record<string, unknown>): Record<string, unknown>[] {
  const containers: Record<string, unknown>[] = [];
  const visited = new WeakSet<object>();
  const walk = (obj: Record<string, unknown>, depth: number) => {
    if (depth > 4 || visited.has(obj)) return;
    visited.add(obj);
    containers.push(obj);
    for (const key of BALANCE_WRAPPER_KEYS) {
      const child = obj[key];
      if (isPlainObject(child)) walk(child, depth + 1);
    }
    for (const listKey of ["payments", "transactions"] as const) {
      const list = obj[listKey];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (isPlainObject(item)) walk(item, depth + 1);
      }
    }
    for (const key of BALANCE_RECURSIVE_ENVELOPE_KEYS) {
      const wrapped = obj[key];
      if (!isPlainObject(wrapped)) continue;
      for (const [subKey, subVal] of Object.entries(wrapped)) {
        if (!BALANCE_NON_WRAPPER_CHILD_KEYS.has(subKey) && isPlainObject(subVal)) {
          walk(subVal, depth + 1);
        }
      }
    }
  };
  walk(root, 0);
  return containers;
}

function hasUnknownFlag(root: Record<string, unknown>): boolean {
  const visited = new WeakSet<object>();
  const walk = (value: unknown, depth: number): boolean => {
    if (depth > 5 || value === null || typeof value !== "object") return false;
    if (visited.has(value)) return false;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        if (walk(item, depth + 1)) return true;
      }
      return false;
    }
    const obj = value as Record<string, unknown>;
    if (obj.unknown === true) return true;
    for (const child of Object.values(obj)) {
      if (child !== null && typeof child === "object" && walk(child, depth + 1)) return true;
    }
    return false;
  };
  return walk(root, 0);
}

const BALANCE_APPROVAL_PENDING_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "pending_approval",
  "needs_approval",
  "required",
]);

const ORDER_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORDER_GID_UUID_RE = /^gid:\/\/(?:shopify|archway)\/Order\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\?.*)?$/i;
const ORDER_GID_NUM_RE = /^gid:\/\/(?:shopify|archway)\/Order\/(\d+)(?:\?.*)?$/i;
const ORDER_NUMBER_RE = /^#?(\d+)$/;
const ORDER_NAME_NUMBER_RE = /^(?:order\s*)?#?(\d+)$/i;

type BalanceApprovalMetadata = {
  needsApproval: boolean;
  hasApprovalId: boolean;
  approvalRequired: boolean;
  approvalId: string | null;
};

function extractBalanceApprovalMetadata(root: Record<string, unknown>): BalanceApprovalMetadata {
  let hasApprovalId = false;
  let approvalRequired = false;
  let approvalId: string | null = null;
  for (const c of balanceContainersOf(root)) {
    const cid = nonEmptyString(c.approvalId);
    if (cid) {
      hasApprovalId = true;
      if (!approvalId) approvalId = cid;
    }
    if (c.approvalRequired === true || c.requiresApproval === true) {
      approvalRequired = true;
    }
    for (const key of BALANCE_COLLECTION_STATUS_KEYS) {
      const raw = c[key];
      if (typeof raw === "string" && raw.trim().toLowerCase() === "needs_approval") {
        approvalRequired = true;
      }
    }
    if (isPlainObject(c.approval)) {
      const aid = nonEmptyString(c.approval.id) ?? nonEmptyString(c.approval.approvalId);
      if (aid) {
        hasApprovalId = true;
        if (!approvalId) approvalId = aid;
      }
      if (
        c.approval.required === true
        || c.approval.approvalRequired === true
        || c.approval.requiresApproval === true
      ) {
        approvalRequired = true;
      }
      const aStatus = lowerString(c.approval.status);
      if (aStatus && BALANCE_APPROVAL_PENDING_STATUSES.has(aStatus)) {
        approvalRequired = true;
      }
    }
  }
  const needsApproval = hasApprovalId || approvalRequired;
  return { needsApproval, hasApprovalId, approvalRequired: needsApproval, approvalId };
}

type ParsedOrderIdentityRef =
  | { kind: "uuid"; value: string }
  | { kind: "number"; value: string }
  | { kind: "opaque"; value: string };

function normalizeOrderDigits(raw: string): string {
  return raw.replace(/^0+(?=\d)/, "");
}

function parseOrderIdentityRef(raw: unknown): ParsedOrderIdentityRef | null {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) return null;
    return { kind: "number", value: String(raw) };
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (ORDER_UUID_RE.test(trimmed)) return { kind: "uuid", value: trimmed.toLowerCase() };
  const gidUuid = ORDER_GID_UUID_RE.exec(trimmed);
  if (gidUuid) return { kind: "uuid", value: gidUuid[1]!.toLowerCase() };
  const gidNum = ORDER_GID_NUM_RE.exec(trimmed);
  if (gidNum) return { kind: "number", value: normalizeOrderDigits(gidNum[1]!) };
  const num = ORDER_NUMBER_RE.exec(trimmed);
  if (num) return { kind: "number", value: normalizeOrderDigits(num[1]!) };
  return { kind: "opaque", value: trimmed };
}

function parseOrderNumberValue(raw: unknown): string | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? String(raw) : null;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const gidNum = ORDER_GID_NUM_RE.exec(trimmed);
  if (gidNum) return normalizeOrderDigits(gidNum[1]!);
  const num = ORDER_NUMBER_RE.exec(trimmed);
  if (num) return normalizeOrderDigits(num[1]!);
  return null;
}

function analyzeBalanceOrderIdentity(
  containers: readonly Record<string, unknown>[],
  orders: readonly Record<string, unknown>[],
  scheduleObjects: readonly Record<string, unknown>[],
  requestedOrderIdOrNumber: string | null,
): { ok: boolean; reason?: string } {
  const returnedUuids = new Set<string>();
  const returnedOpaqueIds = new Set<string>();
  const returnedNumbers = new Set<string>();
  let hasInvalidField = false;

  const recordIdValue = (val: unknown) => {
    const parsed = parseOrderIdentityRef(val);
    if (!parsed) {
      hasInvalidField = true;
      return;
    }
    if (parsed.kind === "uuid") returnedUuids.add(parsed.value);
    else if (parsed.kind === "number") returnedNumbers.add(parsed.value);
    else returnedOpaqueIds.add(parsed.value);
  };

  const recordNumberValue = (val: unknown) => {
    const num = parseOrderNumberValue(val);
    if (num === null) {
      hasInvalidField = true;
      return;
    }
    returnedNumbers.add(num);
  };

  for (const c of containers) {
    if ("orderId" in c && c.orderId !== undefined && c.orderId !== null) recordIdValue(c.orderId);
    if ("orderGid" in c && c.orderGid !== undefined && c.orderGid !== null) recordIdValue(c.orderGid);
    if ("orderNumber" in c && c.orderNumber !== undefined && c.orderNumber !== null) recordNumberValue(c.orderNumber);
  }

  for (const order of orders) {
    if ("id" in order && order.id !== undefined && order.id !== null) recordIdValue(order.id);
    if ("orderId" in order && order.orderId !== undefined && order.orderId !== null) recordIdValue(order.orderId);
    if ("gid" in order && order.gid !== undefined && order.gid !== null) recordIdValue(order.gid);
    if ("orderNumber" in order && order.orderNumber !== undefined && order.orderNumber !== null) recordNumberValue(order.orderNumber);
    if ("number" in order && order.number !== undefined && order.number !== null) recordNumberValue(order.number);
    if ("name" in order && order.name !== undefined && order.name !== null) {
      if (typeof order.name !== "string" || !order.name.trim()) {
        hasInvalidField = true;
      } else {
        const m = ORDER_NAME_NUMBER_RE.exec(order.name.trim());
        if (m) returnedNumbers.add(normalizeOrderDigits(m[1]!));
      }
    }
  }

  for (const sched of scheduleObjects) {
    if ("orderId" in sched && sched.orderId !== undefined && sched.orderId !== null) recordIdValue(sched.orderId);
    if ("orderGid" in sched && sched.orderGid !== undefined && sched.orderGid !== null) recordIdValue(sched.orderGid);
    if ("orderNumber" in sched && sched.orderNumber !== undefined && sched.orderNumber !== null) recordNumberValue(sched.orderNumber);
  }

  if (hasInvalidField) return { ok: false, reason: "invalid order identifier in response" };
  if (returnedUuids.size > 1) return { ok: false, reason: "contradictory order UUIDs in response" };
  if (returnedOpaqueIds.size > 1) return { ok: false, reason: "contradictory order IDs in response" };
  if (returnedUuids.size > 0 && returnedOpaqueIds.size > 0) {
    return { ok: false, reason: "contradictory order identifier formats in response" };
  }
  if (returnedNumbers.size > 1) return { ok: false, reason: "contradictory order numbers in response" };

  if (requestedOrderIdOrNumber !== null) {
    const req = parseOrderIdentityRef(requestedOrderIdOrNumber);
    if (!req) return { ok: false, reason: "invalid requested order identifier" };
    if (req.kind === "uuid") {
      if (returnedOpaqueIds.size > 0) {
        return { ok: false, reason: "returned order id is not a UUID matching requested idOrNumber" };
      }
      if (returnedUuids.size !== 1 || !returnedUuids.has(req.value)) {
        return { ok: false, reason: "returned order UUID does not match requested idOrNumber" };
      }
    } else if (req.kind === "number") {
      if (returnedNumbers.size !== 1 || !returnedNumbers.has(req.value)) {
        return { ok: false, reason: "returned order number does not match requested idOrNumber" };
      }
    } else {
      if (returnedOpaqueIds.size !== 1 || !returnedOpaqueIds.has(req.value)) {
        return { ok: false, reason: "returned order id does not match requested idOrNumber" };
      }
    }
  }

  return { ok: true };
}

type CollectBalanceWireClassification =
  | { kind: "applied" }
  | { kind: "pending"; reason: string }
  | { kind: "refused"; reason: string }
  | { kind: "uncertain"; reason: string };

function classifyCollectBalanceWire(
  body: Record<string, unknown>,
  httpStatus?: number,
  requestContext?: WriteRequestContext,
): CollectBalanceWireClassification {
  if (httpStatus !== undefined && (httpStatus >= 500 || httpStatus === 408)) {
    return { kind: "uncertain", reason: `httpStatus=${httpStatus}` };
  }
  if (httpStatus !== undefined && (httpStatus < 200 || httpStatus >= 400)) {
    return { kind: "refused", reason: `httpStatus=${httpStatus}` };
  }

  const envelopeFailed = hasReconciliationEnvelopeError(body);
  const unknownFlag = hasUnknownFlag(body);
  const containers = balanceContainersOf(body);

  let embeddedHttpRefused = false;
  let embeddedHttpPending = false;
  let embeddedHttpUncertain = false;
  let hasInvalidCollectionStatus = false;

  const observedOutcomes = new Set<string>();
  const failureStatuses = new Set<string>();
  const pendingStatuses = new Set<string>();
  const otherStatuses = new Set<string>();

  for (const c of containers) {
    if (typeof c.status === "number") {
      if (c.status >= 500 || c.status === 408) embeddedHttpUncertain = true;
      else if (c.status >= 400) embeddedHttpRefused = true;
      else if (c.status === 202) embeddedHttpPending = true;
      else if (c === body && !("body" in c)) hasInvalidCollectionStatus = true;
      else if (c.status < 200 || c.status >= 300) embeddedHttpRefused = true;
    }
    for (const key of BALANCE_COLLECTION_STATUS_KEYS) {
      if (!(key in c) || c[key] === undefined) continue;
      if (key === "outcome" && isPlainObject(c[key])) continue;
      if (key === "status" && typeof c[key] === "number") continue;
      if (typeof c[key] !== "string" || !c[key].trim()) {
        hasInvalidCollectionStatus = true;
        continue;
      }
      const val = c[key].trim().toLowerCase();
      if (key === "outcome") observedOutcomes.add(val);
      if (BALANCE_FAILURE_STATUSES.has(val)) {
        failureStatuses.add(val);
      } else if (BALANCE_PENDING_STATUSES.has(val)) {
        pendingStatuses.add(val);
      } else if (val !== "paid" && val !== "succeeded") {
        otherStatuses.add(val);
      }
    }
  }

  const orders: Record<string, unknown>[] = [];
  const visitedOrders = new WeakSet<object>();
  let hasInvalidOrder = false;
  let hasFailedOrderStatus = false;
  let hasUnknownOrderStatus = false;
  let hasInvalidFinancialStatus = false;
  const financialStatuses = new Set<string>();

  for (const c of containers) {
    if ("order" in c) {
      if (!isPlainObject(c.order)) {
        hasInvalidOrder = true;
      } else if (!visitedOrders.has(c.order)) {
        visitedOrders.add(c.order);
        orders.push(c.order);
      }
    }
    if ("orders" in c && c.orders !== undefined) {
      if (!Array.isArray(c.orders) || c.orders.length === 0) {
        hasInvalidOrder = true;
      } else {
        for (const item of c.orders) {
          if (!isPlainObject(item)) {
            hasInvalidOrder = true;
          } else if (!visitedOrders.has(item)) {
            visitedOrders.add(item);
            orders.push(item);
          }
        }
      }
    }
    if ("financialStatus" in c && c.financialStatus !== undefined) {
      const fin = lowerString(c.financialStatus);
      if (!fin) hasInvalidFinancialStatus = true;
      else financialStatuses.add(fin);
    }
  }

  for (const order of orders) {
    const orderStatus = lowerString(order.status);
    if (orderStatus && FAILED_STATUSES.has(orderStatus)) hasFailedOrderStatus = true;
    if (orderStatus === "unknown") hasUnknownOrderStatus = true;
    if (order.financialStatus !== undefined) {
      const fin = lowerString(order.financialStatus);
      if (!fin) hasInvalidFinancialStatus = true;
      else financialStatuses.add(fin);
    }
  }

  const holders: Record<string, unknown>[] = [];
  const seenHolders = new WeakSet<object>();
  for (const h of [...containers, ...orders]) {
    if (seenHolders.has(h)) continue;
    seenHolders.add(h);
    holders.push(h);
  }

  const requestedScheduleId = nonEmptyString(requestContext?.scheduleId);
  const requestedOrderIdOrNumber = nonEmptyOrderRefParam(requestContext?.idOrNumber);
  const explicitTopScheduleIds = new Set<string>();
  const singularEntries: { id: string; status: string | null }[] = [];
  const arrayLists: { ids: Set<string> }[] = [];
  const statusesById = new Map<string, Set<string | null>>();
  const visitedArrays = new WeakSet<object>();
  const scheduleObjects: Record<string, unknown>[] = [];
  const visitedScheduleObjects = new WeakSet<object>();
  let schedulePresent = false;
  let scheduleError: string | null = null;
  const noteScheduleError = (reason: string) => {
    if (!scheduleError) scheduleError = reason;
  };
  const recordScheduleObj = (obj: Record<string, unknown>) => {
    if (visitedScheduleObjects.has(obj)) return;
    visitedScheduleObjects.add(obj);
    scheduleObjects.push(obj);
  };

  const recordStatus = (id: string, status: string | null) => {
    let seen = statusesById.get(id);
    if (!seen) {
      seen = new Set<string | null>();
      statusesById.set(id, seen);
    }
    seen.add(status);
  };

  for (const c of containers) {
    if ("scheduleId" in c && c.scheduleId !== undefined && c.scheduleId !== null) {
      const topId = nonEmptyString(c.scheduleId);
      if (!topId) noteScheduleError("scheduleId is invalid");
      else explicitTopScheduleIds.add(topId);
    }
  }

  for (const holder of holders) {
    for (const key of ["schedule", "paymentSchedule"] as const) {
      if (!(key in holder)) continue;
      schedulePresent = true;
      const raw = holder[key];
      if (!isPlainObject(raw)) {
        noteScheduleError(`${key} is null or invalid`);
        continue;
      }
      recordScheduleObj(raw);
      const { id, error } = scheduleEntryIdOf(raw);
      if (error || !id) {
        noteScheduleError(error ?? `${key}.id is missing`);
        continue;
      }
      const status = lowerString(raw.status);
      singularEntries.push({ id, status });
      recordStatus(id, status);
    }

    for (const key of ["schedules", "paymentSchedules"] as const) {
      if (!(key in holder)) continue;
      schedulePresent = true;
      const raw = holder[key];
      if (!Array.isArray(raw) || raw.length === 0) {
        noteScheduleError(`${key} is empty or invalid`);
        continue;
      }
      if (visitedArrays.has(raw)) continue;
      visitedArrays.add(raw);
      const seenInList = new Set<string>();
      for (let i = 0; i < raw.length; i++) {
        const item = raw[i];
        if (!isPlainObject(item)) {
          noteScheduleError(`${key}[${i}] is not an object`);
          continue;
        }
        recordScheduleObj(item);
        const { id, error } = scheduleEntryIdOf(item);
        if (error || !id) {
          noteScheduleError(`${key}[${i}]: ${error ?? "id is missing"}`);
          continue;
        }
        if (seenInList.has(id)) {
          noteScheduleError(`duplicate schedule id "${id}" in ${key}`);
        }
        seenInList.add(id);
        recordStatus(id, lowerString(item.status));
      }
      arrayLists.push({ ids: seenInList });
    }
  }

  let singularId: string | null = null;
  if (singularEntries.length > 0) {
    singularId = singularEntries[0].id;
    for (let i = 1; i < singularEntries.length; i++) {
      if (singularEntries[i].id !== singularId || singularEntries[i].status !== singularEntries[0].status) {
        noteScheduleError("contradictory schedule representations in response");
      }
    }
  }

  let targetId: string | null = null;
  if (requestedScheduleId !== null) {
    targetId = statusesById.has(requestedScheduleId) ? requestedScheduleId : singularId;
  } else if (singularId !== null) {
    targetId = singularId;
  } else if (statusesById.size === 1) {
    targetId = [...statusesById.keys()][0] ?? null;
  }
  const targetStatuses = targetId !== null ? statusesById.get(targetId) : undefined;
  const targetScheduleHasFailure = Boolean(
    targetStatuses && [...targetStatuses].some((st) => st !== null && BALANCE_FAILURE_STATUSES.has(st)),
  );

  if (envelopeFailed) return { kind: "refused", reason: "balance collection response contains error" };
  if (embeddedHttpRefused) return { kind: "refused", reason: "embedded HTTP refusal status" };
  if (failureStatuses.size > 0) return { kind: "refused", reason: `collection status=${[...failureStatuses][0]}` };
  if (hasFailedOrderStatus) return { kind: "refused", reason: "order status failed" };
  if (targetScheduleHasFailure) return { kind: "refused", reason: "payment schedule status failed" };

  if (httpStatus === 202 || embeddedHttpPending) return { kind: "pending", reason: "status=202" };
  if (pendingStatuses.size > 0) return { kind: "pending", reason: `collection status=${[...pendingStatuses][0]}` };

  if (embeddedHttpUncertain) return { kind: "uncertain", reason: "embedded HTTP server error" };
  if (unknownFlag) return { kind: "uncertain", reason: "unknown=true" };
  if (hasUnknownOrderStatus) return { kind: "uncertain", reason: "order.status=unknown" };
  if (hasInvalidCollectionStatus) return { kind: "uncertain", reason: "invalid collection status value" };
  if (otherStatuses.size > 0) return { kind: "uncertain", reason: `unexpected collection status=${[...otherStatuses][0]}` };
  if (observedOutcomes.size !== 1 || !observedOutcomes.has("paid")) {
    const label = observedOutcomes.size === 0 ? "missing" : [...observedOutcomes].join("|");
    return { kind: "uncertain", reason: `outcome=${label} (expected paid)` };
  }

  if (!schedulePresent || statusesById.size === 0) {
    return { kind: "uncertain", reason: scheduleError ?? "missing payment schedule proof" };
  }
  if (scheduleError) return { kind: "uncertain", reason: scheduleError };

  if (explicitTopScheduleIds.size > 1) {
    return { kind: "uncertain", reason: "contradictory scheduleId values in response" };
  }
  const explicitTopScheduleId = explicitTopScheduleIds.size === 1 ? [...explicitTopScheduleIds][0]! : null;

  for (const [id, statuses] of statusesById.entries()) {
    if (statuses.size > 1) {
      return { kind: "uncertain", reason: `contradictory statuses for schedule "${id}"` };
    }
  }
  if (explicitTopScheduleId !== null && singularId !== null && explicitTopScheduleId !== singularId) {
    return { kind: "uncertain", reason: `contradictory scheduleId="${explicitTopScheduleId}" vs schedule.id="${singularId}"` };
  }
  if (singularId !== null && arrayLists.length > 0) {
    for (const list of arrayLists) {
      if (!list.ids.has(singularId)) {
        return { kind: "uncertain", reason: `contradictory schedule list missing primary schedule "${singularId}"` };
      }
    }
  }

  const statusOf = (id: string): string | null => {
    const set = statusesById.get(id);
    if (!set || set.size !== 1) return null;
    return [...set][0] ?? null;
  };

  if (requestedScheduleId !== null) {
    if (singularId !== null && singularId !== requestedScheduleId) {
      return { kind: "uncertain", reason: `schedule.id="${singularId}" does not match requested scheduleId="${requestedScheduleId}"` };
    }
    if (explicitTopScheduleId !== null && explicitTopScheduleId !== requestedScheduleId) {
      return { kind: "uncertain", reason: `scheduleId="${explicitTopScheduleId}" does not match requested scheduleId="${requestedScheduleId}"` };
    }
    for (const list of arrayLists) {
      if (!list.ids.has(requestedScheduleId)) {
        return { kind: "uncertain", reason: `contradictory schedule list missing requested schedule "${requestedScheduleId}"` };
      }
    }
    if (!statusesById.has(requestedScheduleId)) {
      return { kind: "uncertain", reason: `requested scheduleId="${requestedScheduleId}" missing from payment schedule response` };
    }
    const reqStatus = statusOf(requestedScheduleId);
    if (reqStatus !== "paid") {
      return { kind: "uncertain", reason: `requested schedule "${requestedScheduleId}" status=${reqStatus ?? "missing"} (expected paid)` };
    }
  } else if (singularId !== null) {
    const sStatus = statusOf(singularId);
    if (sStatus !== "paid") {
      return { kind: "uncertain", reason: `schedule.status=${sStatus ?? "missing"} (expected paid)` };
    }
  } else {
    if (statusesById.size !== 1) {
      return { kind: "uncertain", reason: "ambiguous multi-schedule response without requested scheduleId" };
    }
    const onlyId = [...statusesById.keys()][0]!;
    if (explicitTopScheduleId !== null && explicitTopScheduleId !== onlyId) {
      return { kind: "uncertain", reason: `contradictory scheduleId="${explicitTopScheduleId}" vs schedule "${onlyId}"` };
    }
    const onlyStatus = statusOf(onlyId);
    if (onlyStatus !== "paid") {
      return { kind: "uncertain", reason: `schedule.status=${onlyStatus ?? "missing"} (expected paid)` };
    }
  }

  const orderIdentity = analyzeBalanceOrderIdentity(containers, orders, scheduleObjects, requestedOrderIdOrNumber);
  if (!orderIdentity.ok) {
    return { kind: "uncertain", reason: orderIdentity.reason ?? "order identity mismatch" };
  }

  if (hasInvalidOrder) return { kind: "uncertain", reason: "order is null or invalid" };
  if (hasInvalidFinancialStatus) return { kind: "uncertain", reason: "order.financialStatus is invalid" };
  if (financialStatuses.size > 1) {
    return { kind: "uncertain", reason: `contradictory order.financialStatus values (${[...financialStatuses].join("|")})` };
  }
  for (const fin of financialStatuses) {
    if (!COLLECT_BALANCE_ORDER_STATUSES.has(fin)) {
      return { kind: "uncertain", reason: `order.financialStatus=${fin} (expected paid|partially_paid)` };
    }
  }

  return { kind: "applied" };
}

function checkCollectBalancePositiveProof(
  body: Record<string, unknown>,
  requestContext?: WriteRequestContext,
): string | null {
  const result = classifyCollectBalanceWire(body, 200, requestContext);
  return result.kind === "applied" ? null : result.reason;
}

function checkCaptureOrVoidPositiveProof(body: Record<string, unknown>, kind: "capture" | "void"): string | null {
  const containers = wrapperObjectsOf(body);
  const directKeys = kind === "capture"
    ? ["capture", "captures", "payment", "payments", "transaction", "transactions"]
    : ["void", "voids", "payment", "payments", "transaction", "transactions"];
  const allowedStatuses = kind === "capture" ? CAPTURE_POSITIVE_STATUSES : VOID_POSITIVE_STATUSES;
  const expectedLabel = [...allowedStatuses].join("|");
  const entities: { path: string; entity: Record<string, unknown> }[] = [];

  for (const c of containers) {
    for (const key of directKeys) {
      if (!(key in c)) continue;
      const val = c[key];
      if (val === null || val === undefined) return `${key} is null`;
      if (Array.isArray(val)) {
        if (val.length === 0) return `${key} is empty`;
        for (let i = 0; i < val.length; i++) {
          if (!isPlainObject(val[i])) return `${key}[${i}] is not an object`;
          entities.push({ path: `${key}[${i}]`, entity: val[i] as Record<string, unknown> });
        }
      } else if (isPlainObject(val)) {
        entities.push({ path: key, entity: val });
      } else {
        return `${key} is not an object`;
      }
    }
  }

  if (entities.length > 0) {
    for (const { path, entity } of entities) {
      const id = entityIdOf(entity, ["paymentId", "transactionId", "captureId", "voidId"]);
      if (!id) return `${path}.id is missing`;
      const status = lowerString(entity.status);
      if (!status || !allowedStatuses.has(status)) {
        return `${path}.status=${status ?? "missing"} (expected ${expectedLabel})`;
      }
    }
    for (const c of containers) {
      if (isPlainObject(c.order) && c.order.financialStatus !== undefined) {
        const fin = lowerString(c.order.financialStatus);
        if (!fin || !allowedStatuses.has(fin)) {
          return `order.financialStatus=${fin ?? "missing"} (expected ${expectedLabel})`;
        }
      }
    }
    return null;
  }

  for (const c of containers) {
    if (!("order" in c)) continue;
    if (!isPlainObject(c.order)) return "order is null";
    if (!entityIdOf(c.order)) return "order.id is missing";
    const fin = lowerString(c.order.financialStatus);
    if (!fin || !allowedStatuses.has(fin)) {
      return `order.financialStatus=${fin ?? "missing"} (expected ${expectedLabel})`;
    }
    return null;
  }

  const topId = entityIdOf(body, ["paymentId", "transactionId", "captureId", "voidId", "orderId"]);
  const topStatus = lowerString(body.financialStatus) ?? lowerString(body.status);
  if (topId && topStatus && allowedStatuses.has(topStatus)) return null;

  return `missing settled ${kind} entity or order financialStatus`;
}

function checkOrderCancelPositiveProof(body: Record<string, unknown>): string | null {
  const containers = wrapperObjectsOf(body);
  for (const c of containers) {
    if (!("order" in c)) continue;
    if (!isPlainObject(c.order)) return "order is null";
    if (!entityIdOf(c.order)) return "order.id is missing";
    const orderStatus = lowerString(c.order.status);
    if (orderStatus && CANCELLED_STATUSES.has(orderStatus)) return null;
    if (nonEmptyString(c.order.cancelledAt)) return null;
    return `order.status=${orderStatus ?? "missing"}`;
  }
  const topStatus = lowerString(body.status);
  if (topStatus && CANCELLED_STATUSES.has(topStatus)) return null;
  return "missing cancelled order confirmation";
}

function checkActionPositiveProof(
  action: string,
  body: Record<string, unknown>,
  requestContext?: WriteRequestContext,
): string | null {
  switch (financialActionKindOf(action)) {
    case "refund": return checkRefundPositiveProof(body);
    case "capture": return checkCaptureOrVoidPositiveProof(body, "capture");
    case "void": return checkCaptureOrVoidPositiveProof(body, "void");
    case "collect_balance": return checkCollectBalancePositiveProof(body, requestContext);
    case "order_cancel": return checkOrderCancelPositiveProof(body);
    case "reconciliation": {
      const recon = classifyReconciliationWire(body, requestContext);
      return recon.kind === "resolved" ? null : recon.reason;
    }
    default: return null;
  }
}

function hasVerifiedSuccessPayload(body: Record<string, unknown>): boolean {
  if (
    body.ok === true || body.success === true || body.deleted === true || body.updated === true
    || body.applied === true || body.removed === true || body.revoked === true || body.sent === true
  ) {
    return true;
  }
  const topStatus = lowerString(body.status);
  const topState = lowerString(body.state);
  if (topStatus && SETTLED_STATUSES.has(topStatus)) return true;
  if (topState && SETTLED_STATUSES.has(topState)) return true;
  for (const key of Object.keys(body)) {
    if (!SUCCESS_PAYLOAD_KEYS.has(key)) continue;
    const value = body[key];
    if (value === undefined || value === null || value === false) continue;
    if (NON_EMPTY_ID_KEYS.has(key) && typeof value === "string" && !value.trim()) continue;
    return true;
  }
  return false;
}

export function classifyWriteAnswer(
  engine: Engine,
  action: string,
  a: EngineAnswer,
  idempotencyKey: string,
  requestContext?: WriteRequestContext,
): ToolResult {
  const receipt = receiptOf(engine, a.governanceRequest);

  if (a.status >= 500 || a.status === 408) {
    return uncertainWrite(engine, action, idempotencyKey, {
      status: a.status,
      governanceRequest: a.governanceRequest,
      message: `the engine answered HTTP ${a.status}; the write may have executed before failing.`,
      error: isPlainObject(a.body) ? a.body : undefined,
    });
  }

  if (a.status === 409 && isPlainObject(a.body)) {
    const conflictCode = conflictCodeOf(a.body);
    if (conflictCode) {
      return uncertainWrite(engine, action, idempotencyKey, {
        status: a.status,
        governanceRequest: a.governanceRequest ?? nonEmptyString(a.body.requestId),
        message: `the engine answered HTTP 409 (${conflictCode}); keep the same idempotencyKey and inspect status before retrying.`,
        error: a.body,
      });
    }
  }

  if (a.status < 200 || a.status >= 300) {
    const body = isPlainObject(a.body) ? a.body : { message: a.body };
    return failure({ outcome: "refused", action, status: a.status, receipt, error: body });
  }

  if (a.malformedBody !== undefined || !isPlainObject(a.body)) {
    const reason = a.malformedBody === "empty"
      ? `the engine answered HTTP ${a.status} with an empty response body`
      : a.malformedBody === "invalid_json"
        ? `the engine answered HTTP ${a.status} with malformed JSON`
        : `the engine answered HTTP ${a.status} with a non-object JSON body`;
    return uncertainWrite(engine, action, idempotencyKey, {
      status: a.status,
      governanceRequest: a.governanceRequest,
      message: `${reason}; the write outcome could not be verified.`,
    });
  }

  const body = a.body;
  const topStatus = lowerString(body.status);
  const isReconciliationWireBody = isReconciliationResolveAction(action)
    && a.status !== 202
    && (
      "resolutionStatus" in body
      || "resolved" in body
      || "operationId" in body
      || "resolution" in body
      || "data" in body
      || "result" in body
      || "payload" in body
      || "response" in body
    );

  if (!isReconciliationWireBody && topStatus === "pending_approval") {
    const approvalId = nonEmptyString(body.requestId) ?? nonEmptyString(body.approvalId) ?? nonEmptyString(a.governanceRequest);
    if (!approvalId) {
      return uncertainWrite(engine, action, idempotencyKey, {
        status: a.status,
        governanceRequest: a.governanceRequest,
        message: `the engine answered HTTP ${a.status} with pending_approval but no requestId or approvalId.`,
      });
    }
    return { content: text({ ...pending(engine, action, { ...body, requestId: approvalId }), receipt, idempotencyKey }) };
  }

  if (!isReconciliationWireBody) {
    const approvalMeta = extractBalanceApprovalMetadata(body);
    if (topStatus === "needs_approval" || approvalMeta.needsApproval) {
      return {
        content: text({
          outcome: "needs_approval",
          action,
          status: a.status,
          approvalId: approvalMeta.approvalId ?? nonEmptyString(body.requestId) ?? nonEmptyString(a.governanceRequest),
          receipt,
          idempotencyKey,
          result: body,
          next: "Approval is required before this write executes. Poll commerce_approval_status once approved; keep the same idempotencyKey.",
        }),
      };
    }
  }

  if (isReconciliationResolveAction(action) && a.status !== 202) {
    const recon = classifyReconciliationWire(body, requestContext);
    if (recon.kind === "refused") {
      return failure({ outcome: "refused", action, status: a.status, receipt, idempotencyKey, error: body });
    }
    if (recon.kind === "invalid") {
      return uncertainWrite(engine, action, idempotencyKey, {
        status: a.status,
        governanceRequest: a.governanceRequest,
        message: `the engine answered HTTP ${a.status} with ${recon.reason}; the reconciliation outcome could not be verified.`,
        error: body,
      });
    }
    if (recon.kind === "pending") {
      return {
        content: text({
          outcome: "pending",
          action,
          status: a.status,
          receipt,
          idempotencyKey,
          result: body,
          next: "The engine accepted the write, but it has not settled yet. Poll status (or commerce_approval_status if a receipt id is present) before assuming completion, and reuse the same idempotencyKey on any retry.",
        }),
      };
    }
    return { content: text({ outcome: "applied", action, receipt, result: body }) };
  }

  if (financialActionKindOf(action) === "collect_balance") {
    const bal = classifyCollectBalanceWire(body, a.status, requestContext);
    if (bal.kind === "refused") {
      return failure({ outcome: "refused", action, status: a.status, receipt, idempotencyKey, error: body });
    }
    if (bal.kind === "pending") {
      return {
        content: text({
          outcome: "pending",
          action,
          status: a.status,
          receipt,
          idempotencyKey,
          result: body,
          next: "The engine accepted the write, but it has not settled yet. Poll status (or commerce_approval_status if a receipt id is present) before assuming completion, and reuse the same idempotencyKey on any retry.",
        }),
      };
    }
    if (bal.kind === "uncertain") {
      return uncertainWrite(engine, action, idempotencyKey, {
        status: a.status,
        governanceRequest: a.governanceRequest,
        message: `the engine answered HTTP ${a.status} without positive completion proof for ${action} (${bal.reason}); the write outcome could not be confirmed.`,
      });
    }
    return { content: text({ outcome: "applied", action, receipt, result: body }) };
  }

  const scan = scanPayload(body, action);

  if (financialActionKindOf(action) === "refund") {
    const legIntegrityError = refundLegIntegrityProblem(body);
    if (legIntegrityError) {
      return uncertainWrite(engine, action, idempotencyKey, {
        status: a.status,
        governanceRequest: a.governanceRequest,
        message: `the engine answered HTTP ${a.status} with inconsistent refund legs (${legIntegrityError}); the refund outcome could not be confirmed.`,
      });
    }
  }

  if (scan.refused) {
    return failure({ outcome: "refused", action, status: a.status, receipt, idempotencyKey, error: body });
  }

  if (a.status === 202 || scan.pending) {
    return {
      content: text({
        outcome: "pending",
        action,
        status: a.status,
        receipt,
        idempotencyKey,
        result: body,
        next: "The engine accepted the write, but it has not settled yet. Poll status (or commerce_approval_status if a receipt id is present) before assuming completion, and reuse the same idempotencyKey on any retry.",
      }),
    };
  }

  if (scan.uncertain) {
    return uncertainWrite(engine, action, idempotencyKey, {
      status: a.status,
      governanceRequest: a.governanceRequest,
      message: `the engine answered HTTP ${a.status} with unverified status (${scan.uncertain}); the write outcome could not be confirmed.`,
    });
  }

  const missingProof = checkActionPositiveProof(action, body, requestContext);
  if (missingProof) {
    return uncertainWrite(engine, action, idempotencyKey, {
      status: a.status,
      governanceRequest: a.governanceRequest,
      message: `the engine answered HTTP ${a.status} without positive completion proof for ${action} (${missingProof}); the write outcome could not be confirmed.`,
    });
  }

  if (!hasVerifiedSuccessPayload(body)) {
    return uncertainWrite(engine, action, idempotencyKey, {
      status: a.status,
      governanceRequest: a.governanceRequest,
      message: `the engine answered HTTP ${a.status} without a verified success or resource payload; the write outcome could not be confirmed.`,
    });
  }

  return { content: text({ outcome: "applied", action, receipt, result: body }) };
}

function readTool(engine: Engine, r: OperatorManifest["reads"][number]): Tool {
  const path = r.path.replace("/admin/v1/orgs/{orgId}", "");
  const pathArgs = [...path.matchAll(/\{([A-Za-z]+)\}/g)].map((m) => m[1]);
  const query = r.query?.properties ?? {};
  const schema: Schema = {
    type: "object", additionalProperties: false,
    properties: { ...Object.fromEntries(pathArgs.map((p) => [p, { type: "string", description: p === "idOrNumber" ? "The order's id or its number" : "The id" }])), ...query },
    required: [...pathArgs, ...(r.query?.required ?? [])],
  };
  const next = "after" in query ? "after" : "cursor" in query ? "cursor" : null;
  return {
    name: r.tool.startsWith("cm_") ? r.tool : `commerce_${r.tool}`, description: `${r.summary}${next ? ` Returns pageInfo.nextCursor; pass it as ${next} for the next page.` : ""} Read-only.`, inputSchema: schema,
    annotations: { title: r.tool, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args) {
      const bad = problems(schema, args);
      if (bad.length) return failure({ outcome: "invalid_input", problems: bad, sent: false });
      let a: EngineAnswer;
      try { a = await engine.call(readRequest(path, args)); } catch (e) { return unreachable(e); }
      if (a.status >= 200 && a.status < 300) {
        if (a.malformedBody !== undefined) {
          return failure({
            outcome: "uncertain",
            status: a.status,
            message: `the engine answered HTTP ${a.status} with ${a.malformedBody === "empty" ? "an empty body" : "malformed JSON"}`,
          });
        }
        return { content: text({ outcome: "read", result: a.body }) };
      }
      return failure({ outcome: "refused", status: a.status, error: a.body });
    },
  };
}

const isSummaryOnlyShopifyPreview = (body: unknown): body is Record<string, unknown> =>
  isPlainObject(body) && !("profile" in body) && "plan" in body;

function shopifyProfileTool(preview: () => Promise<EngineAnswer>): Tool {
  return {
    name: "commerce_shopify_profile_preview",
    description: "Read the configured Shopify source and preview store settings for this shop. Returns proposed fields, review counts and handoff steps. Never applies settings. Takes no credentials or other arguments.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: { title: "Shopify settings preview", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async run(args) {
      if (Object.keys(args).length) return failure({ outcome: "invalid_input", problems: ["The preview takes no arguments"], sent: false });
      try {
        const { status, body } = await preview();
        if (status !== 200 || !isSummaryOnlyShopifyPreview(body)) {
          return failure({ outcome: "refused", status, error: "Shopify settings preview unavailable" });
        }
        return { content: text({ outcome: "read", result: body }) };
      } catch {
        return failure({ outcome: "unreachable", error: "Shopify settings preview unavailable" });
      }
    },
  };
}

type ApprovalOutcomeClassification = {
  outcome: "applied" | "pending" | "refused" | "uncertain" | "needs_approval";
  next?: string;
  invalid?: boolean;
};

function classifyReconciliationSummary(
  summary: Record<string, unknown>,
  requestContext?: WriteRequestContext,
): ApprovalOutcomeClassification {
  const httpStatus = typeof summary.httpStatus === "number" ? summary.httpStatus : null;
  if (httpStatus !== null) {
    if (httpStatus >= 500 || httpStatus === 408) {
      return {
        outcome: "uncertain",
        next: `The approval is marked executed, but the recorded HTTP status is ${httpStatus}. Inspect the underlying payment operation before assuming completion.`,
      };
    }
    if (httpStatus >= 400) return { outcome: "refused" };
    if (httpStatus === 202) {
      return {
        outcome: "pending",
        next: "The approved action ran, but settlement or downstream processing is still pending. Inspect the resource or reconciliation queue before assuming completion.",
      };
    }
  }

  const resourceKind = lowerString(summary.resourceKind);
  const hasResourceId = summary.hasResourceId;
  const operation = typeof summary.operation === "string" && summary.operation.length > 0 ? summary.operation : null;
  const provider = typeof summary.provider === "string" && summary.provider.length > 0 ? summary.provider : null;
  const resolution = typeof summary.resolution === "string" && summary.resolution.length > 0 ? summary.resolution : null;
  const summaryStatus = lowerString(summary.status);
  const state = typeof summary.state === "string" && summary.state.length > 0 ? summary.state : null;
  const resolutionStatus = typeof summary.resolutionStatus === "string" && summary.resolutionStatus.length > 0 ? summary.resolutionStatus : null;
  const resolved = typeof summary.resolved === "boolean" ? summary.resolved : null;
  const providerStatus = isCanonicalNonEmptyString(summary.providerStatus) ? summary.providerStatus.toLowerCase() : null;
  const nextDueAt = summary.nextDueAt;
  const hasNextDueAt = nextDueAt !== null && nextDueAt !== undefined;
  const checkoutReleased = typeof summary.checkoutReleased === "boolean" ? summary.checkoutReleased : undefined;

  if (summaryStatus === "failed") {
    return { outcome: "refused" };
  }

  if (summary.contractValid !== true) {
    return {
      outcome: "uncertain",
      invalid: true,
      next: "The approval is marked executed, but the summary reports an invalid or contradictory reconciliation response. Inspect the underlying payment operation.",
    };
  }

  const expectedResolution = nonEmptyString(requestContext?.resolution);
  if (expectedResolution && resolution !== expectedResolution) {
    return {
      outcome: "uncertain",
      invalid: true,
      next: `The approval is marked executed, but the summary reports a contradictory reconciliation response (resolution=${resolution ?? "missing"} does not match requested resolution=${expectedResolution}). Inspect the underlying payment operation.`,
    };
  }

  const contradictions = reconciliationContradictions({
    resolved,
    resolutionStatus,
    resolution,
    operation,
    provider,
    state,
    providerStatus,
    nextDueAt,
    checkoutReleased,
  });
  if (contradictions.length > 0) {
    return {
      outcome: "uncertain",
      invalid: true,
      next: `The approval is marked executed, but the summary reports a contradictory reconciliation response (${contradictions.join("; ")}). Inspect the underlying payment operation.`,
    };
  }

  if (resolutionStatus && FAILED_STATUSES.has(resolutionStatus)) {
    return { outcome: "refused" };
  }
  if (summaryStatus && FAILED_STATUSES.has(summaryStatus) && !(summaryStatus === "refused" && resolved === true && state === "refused")) {
    return { outcome: "refused" };
  }
  if (state === "refused" && resolved !== true) {
    return { outcome: "refused" };
  }
  if (
    resolved === false
    || checkoutReleased === false
    || hasNextDueAt
    || (resolutionStatus !== null && resolutionStatus !== "resolved")
    || (state !== null && PENDING_STATUSES.has(state))
  ) {
    return {
      outcome: "pending",
      next: "The approved action ran, but settlement or downstream processing is still pending. Inspect the resource or reconciliation queue before assuming completion.",
    };
  }

  if (
    resourceKind === "reconciliation"
    && hasResourceId === true
    && resolved === true
    && resolutionStatus === "resolved"
    && nextDueAt === null
    && state !== null
    && RECONCILIATION_RESOLVED_STATES.has(state)
    && resolution !== null
    && isReconciliationResolution(resolution)
    && state === RESOLVED_STATE_BY_RESOLUTION[resolution]
    && providerStatus !== null
    && isAllowedResolvedProviderStatus(resolution, providerStatus, operation)
  ) {
    return { outcome: "applied" };
  }

  return {
    outcome: "uncertain",
    next: "The approval for reconciliation is marked executed, but the execution summary did not confirm resolved reconciliation completion. Inspect the underlying payment operation.",
  };
}

function classifyOutcomeSummary(
  action: string,
  summary: Record<string, unknown>,
  requestContext?: WriteRequestContext,
): ApprovalOutcomeClassification {
  const kind = financialActionKindOf(action);
  if (kind === "reconciliation") return classifyReconciliationSummary(summary, requestContext);

  const httpStatus = typeof summary.httpStatus === "number" ? summary.httpStatus : null;
  const resourceKind = lowerString(summary.resourceKind);
  const hasResourceId = summary.hasResourceId === true;
  const financialStatus = lowerString(summary.financialStatus);
  const status = lowerString(summary.status);
  const state = lowerString(summary.state);
  const effectiveStatus = status ?? state;
  const cancelAction = isCancelAction(action);
  const declineAction = isDeclineAction(action);

  if (httpStatus !== null) {
    if (httpStatus >= 500 || httpStatus === 408) {
      return {
        outcome: "uncertain",
        next: `The approval is marked executed, but the recorded HTTP status is ${httpStatus}. Inspect the underlying order or payment operation before assuming completion.`,
      };
    }
    if (httpStatus >= 400) {
      return { outcome: "refused" };
    }
  }

  if (summary.hasApprovalId === true || summary.approvalRequired === true) {
    return {
      outcome: "needs_approval",
      next: "Approval is required before this write executes. Poll commerce_approval_status once approved; keep the same idempotencyKey.",
    };
  }

  const failedLegCount = typeof summary.failedLegCount === "number" && Number.isInteger(summary.failedLegCount) ? summary.failedLegCount : null;
  const pendingLegCount = typeof summary.pendingLegCount === "number" && Number.isInteger(summary.pendingLegCount) ? summary.pendingLegCount : null;
  const refundLegCount = typeof summary.refundLegCount === "number" && Number.isInteger(summary.refundLegCount) ? summary.refundLegCount : null;

  if (failedLegCount !== null && failedLegCount > 0) {
    return { outcome: "refused" };
  }

  const observedStatuses = [effectiveStatus, ...(kind === "capture" || kind === "void" ? [financialStatus] : [])].filter(
    (value): value is string => value !== null,
  );
  for (const observed of observedStatuses) {
    if (FAILED_STATUSES.has(observed)) return { outcome: "refused" };
    if (DECLINED_STATUSES.has(observed) && !declineAction) return { outcome: "refused" };
    if (CANCELLED_STATUSES.has(observed) && !cancelAction) return { outcome: "refused" };
  }

  if (
    httpStatus === 202
    || (pendingLegCount !== null && pendingLegCount > 0)
    || observedStatuses.some((observed) => PENDING_STATUSES.has(observed))
  ) {
    return {
      outcome: "pending",
      next: "The approved action ran, but settlement or downstream processing is still pending. Inspect the resource or reconciliation queue before assuming completion.",
    };
  }

  if (observedStatuses.includes("unknown")) {
    return {
      outcome: "uncertain",
      next: "The approval is marked executed, but the execution summary reports an unknown status. Inspect the underlying order or payment operation.",
    };
  }

  if (kind === "refund") {
    const legsValid = (refundLegCount === null && pendingLegCount === null && failedLegCount === null)
      || (refundLegCount !== null && refundLegCount > 0 && pendingLegCount === 0 && failedLegCount === 0);
    if (resourceKind === "refund" && hasResourceId && status !== null && REFUND_POSITIVE_STATUSES.has(status) && legsValid) {
      return { outcome: "applied" };
    }
    return {
      outcome: "uncertain",
      next: `The approval for ${action} is marked executed, but the execution summary did not confirm a succeeded refund. Inspect the underlying order and refund.`,
    };
  }

  if (kind === "capture") {
    const proofStatus = resourceKind === "order" ? financialStatus : (status ?? financialStatus);
    const kindOk = resourceKind === "order" || resourceKind === "payment";
    const noConflict = (status === null || CAPTURE_POSITIVE_STATUSES.has(status))
      && (financialStatus === null || CAPTURE_POSITIVE_STATUSES.has(financialStatus));
    if (kindOk && hasResourceId && proofStatus !== null && CAPTURE_POSITIVE_STATUSES.has(proofStatus) && noConflict) {
      return { outcome: "applied" };
    }
    return {
      outcome: "uncertain",
      next: `The approval for ${action} is marked executed, but the execution summary did not confirm a settled capture. Inspect the underlying order.`,
    };
  }

  if (kind === "void") {
    const proofStatus = resourceKind === "order" ? financialStatus : (status ?? financialStatus);
    const kindOk = resourceKind === "order" || resourceKind === "payment";
    const noConflict = (status === null || VOID_POSITIVE_STATUSES.has(status))
      && (financialStatus === null || VOID_POSITIVE_STATUSES.has(financialStatus));
    if (kindOk && hasResourceId && proofStatus !== null && VOID_POSITIVE_STATUSES.has(proofStatus) && noConflict) {
      return { outcome: "applied" };
    }
    return {
      outcome: "uncertain",
      next: `The approval for ${action} is marked executed, but the execution summary did not confirm a settled void. Inspect the underlying order.`,
    };
  }

  if (kind === "collect_balance") {
    const scheduleStatus = lowerString(summary.scheduleStatus);
    const hasScheduleId = summary.hasScheduleId === true
      || (resourceKind === "payment_schedule" && hasResourceId);
    const requestedScheduleMatched = summary.requestedScheduleMatched === true;
    const requestedOrderMatched = summary.requestedOrderMatched === true;
    const summaryScheduleId = nonEmptyString(summary.scheduleId);
    const requestedScheduleId = nonEmptyString(requestContext?.scheduleId);
    const directScheduleIdMatches = !requestedScheduleId || !summaryScheduleId || summaryScheduleId === requestedScheduleId;
    const summaryOrderId = nonEmptyOrderRefParam(summary.orderId);
    const requestedOrderId = nonEmptyOrderRefParam(requestContext?.idOrNumber);
    const directOrderIdMatches = !requestedOrderId || !summaryOrderId || (() => {
      const req = parseOrderIdentityRef(requestedOrderId);
      const got = parseOrderIdentityRef(summaryOrderId);
      return Boolean(req && got && req.kind === got.kind && req.value === got.value);
    })();

    if (
      scheduleStatus !== null
      && (FAILED_STATUSES.has(scheduleStatus) || DECLINED_STATUSES.has(scheduleStatus) || CANCELLED_STATUSES.has(scheduleStatus))
    ) {
      return { outcome: "refused" };
    }

    const orderFinancialOk = financialStatus === null || COLLECT_BALANCE_ORDER_STATUSES.has(financialStatus);
    if (
      status === "paid"
      && hasScheduleId
      && scheduleStatus === "paid"
      && requestedScheduleMatched
      && requestedOrderMatched
      && directScheduleIdMatches
      && directOrderIdMatches
      && orderFinancialOk
    ) {
      return { outcome: "applied" };
    }
    return {
      outcome: "uncertain",
      next: `The approval for ${action} is marked executed, but the execution summary did not confirm payment of the requested order and payment schedule. Inspect the underlying order and payment schedule.`,
    };
  }

  if (effectiveStatus && !SETTLED_STATUSES.has(effectiveStatus)) {
    return {
      outcome: "uncertain",
      next: `The approval is marked executed, but the execution summary status (${effectiveStatus}) is unverified.`,
    };
  }
  return { outcome: "applied" };
}

function classifyExecutedApprovalOutcome(
  action: string,
  outcome: unknown,
  topResult: unknown,
  requestContext?: WriteRequestContext,
): ApprovalOutcomeClassification {
  const candidates = [outcome, topResult].filter(isPlainObject);
  if (candidates.length === 0) {
    return {
      outcome: "uncertain",
      next: "The approval is marked executed, but the engine returned no execution outcome to verify completion.",
    };
  }

  const outcomeObj = isPlainObject(outcome) ? outcome : null;
  if (outcomeObj) {
    if (outcomeObj.ok === false) return { outcome: "refused" };
    if (outcomeObj.unknown === true) {
      return {
        outcome: "uncertain",
        next: "The approval is marked executed, but the execution outcome is unknown.",
      };
    }
  }

  const summaryObj = outcomeObj && isPlainObject(outcomeObj.summary) ? outcomeObj.summary : null;
  const unwrapBody = (value: Record<string, unknown>): Record<string, unknown> => {
    if (isPlainObject(value.detail)) {
      return isPlainObject(value.detail.body) ? value.detail.body : value.detail;
    }
    if (isPlainObject(value.body)) return value.body;
    return value;
  };
  const hasDetailedTopResult = isPlainObject(topResult);
  const hasDetailedOutcome = outcomeObj !== null && (
    "detail" in outcomeObj
    || "body" in outcomeObj
    || Object.keys(outcomeObj).some((k) => k !== "ok" && k !== "summary")
  );

  // Reconciliation payloads enforce strict coherence before generic pending scans so contradictory
  // responses (e.g., resolved=true with state=reconciling or providerStatus=pending) fail closed.
  if (isReconciliationResolveAction(action)) {
    if (hasDetailedTopResult || hasDetailedOutcome) {
      const detailContainer = (hasDetailedTopResult ? topResult : outcomeObj) as Record<string, unknown>;
      const detailBody = unwrapBody(detailContainer);
      const recon = classifyReconciliationWire(detailBody, requestContext);
      if (recon.kind === "invalid") {
        return {
          outcome: "uncertain",
          invalid: true,
          next: `The approval is marked executed, but the execution result returned ${recon.reason}. Inspect the underlying payment operation.`,
        };
      }
      if (recon.kind === "refused") return { outcome: "refused" };
      if (recon.kind === "pending") {
        return {
          outcome: "pending",
          next: "The approved action ran, but settlement or downstream processing is still pending. Inspect the resource or reconciliation queue before assuming completion.",
        };
      }
      if (summaryObj) {
        const summaryClass = classifyReconciliationSummary(summaryObj, requestContext);
        if (summaryClass.outcome !== "applied") return summaryClass;
      }
      return { outcome: "applied" };
    }
    if (summaryObj) return classifyReconciliationSummary(summaryObj, requestContext);
    return {
      outcome: "uncertain",
      next: `The approval for ${action} is marked executed, but the engine returned no execution summary or detail. Inspect the underlying payment operation before assuming completion.`,
    };
  }

  if (financialActionKindOf(action) === "collect_balance") {
    if (hasDetailedTopResult || hasDetailedOutcome) {
      const detailContainer = (hasDetailedTopResult ? topResult : outcomeObj) as Record<string, unknown>;
      const detailHttpStatus = isPlainObject(detailContainer.detail) && typeof detailContainer.detail.status === "number"
        ? detailContainer.detail.status
        : typeof detailContainer.status === "number"
          ? detailContainer.status
          : undefined;
      const detailBody = unwrapBody(detailContainer);
      if (detailHttpStatus !== undefined && (detailHttpStatus >= 500 || detailHttpStatus === 408)) {
        return {
          outcome: "uncertain",
          next: `The approval is marked executed, but the recorded HTTP status is ${detailHttpStatus}. Inspect the underlying order and payment schedule before assuming completion.`,
        };
      }
      if (detailHttpStatus !== undefined && (detailHttpStatus < 200 || detailHttpStatus >= 400)) {
        return { outcome: "refused" };
      }
      if (extractBalanceApprovalMetadata(detailBody).needsApproval) {
        return {
          outcome: "needs_approval",
          next: "Approval is required before this write executes. Poll commerce_approval_status once approved; keep the same idempotencyKey.",
        };
      }
      const bal = classifyCollectBalanceWire(detailBody, detailHttpStatus, requestContext);
      if (bal.kind === "refused") return { outcome: "refused" };
      if (bal.kind === "pending") {
        return {
          outcome: "pending",
          next: "The approved action ran, but settlement or downstream processing is still pending. Inspect the resource or reconciliation queue before assuming completion.",
        };
      }
      if (bal.kind === "uncertain") {
        return {
          outcome: "uncertain",
          next: `The approval is marked executed, but positive completion proof for ${action} is missing (${bal.reason}).`,
        };
      }
      if (summaryObj) {
        const summaryClass = classifyOutcomeSummary(action, summaryObj, requestContext);
        if (summaryClass.outcome !== "applied") return summaryClass;
      }
      return { outcome: "applied" };
    }
    if (summaryObj) return classifyOutcomeSummary(action, summaryObj, requestContext);
    return {
      outcome: "uncertain",
      next: `The approval for ${action} is marked executed, but the engine returned no execution summary or detail. Inspect the underlying order and payment schedule before assuming completion.`,
    };
  }

  // When the approval only carries `{ ok: true, summary }`, classify directly through the summary contract.
  if (!hasDetailedTopResult && !hasDetailedOutcome && summaryObj) {
    return classifyOutcomeSummary(action, summaryObj, requestContext);
  }

  if (financialActionKindOf(action) === "refund" && (hasDetailedTopResult || hasDetailedOutcome)) {
    const detailBody = unwrapBody((hasDetailedTopResult ? topResult : outcomeObj) as Record<string, unknown>);
    const legIntegrityError = refundLegIntegrityProblem(detailBody);
    if (legIntegrityError) {
      return {
        outcome: "uncertain",
        next: `The approval is marked executed, but refund legs are inconsistent (${legIntegrityError}).`,
      };
    }
  }

  let pendingReason: string | null = null;
  let uncertainReason: string | null = null;
  for (const candidate of candidates) {
    const scan = scanPayload(candidate, action);
    if (scan.refused) return { outcome: "refused" };
    if (scan.pending && !pendingReason) pendingReason = scan.pending;
    if (scan.uncertain && !uncertainReason) uncertainReason = scan.uncertain;
  }

  const summaryClassification = summaryObj ? classifyOutcomeSummary(action, summaryObj, requestContext) : null;
  if (summaryClassification?.outcome === "refused") {
    return { outcome: "refused" };
  }
  if (summaryClassification?.invalid) {
    return summaryClassification;
  }

  if (pendingReason || summaryClassification?.outcome === "pending") {
    return {
      outcome: "pending",
      next: summaryClassification?.next ?? "The approved action ran, but settlement or downstream processing is still pending. Inspect the resource or reconciliation queue before assuming completion.",
    };
  }

  if (uncertainReason) {
    return {
      outcome: "uncertain",
      next: `The approval is marked executed, but the execution outcome is unverified (${uncertainReason}).`,
    };
  }

  if (hasDetailedTopResult || hasDetailedOutcome) {
    const detailBody = unwrapBody((hasDetailedTopResult ? topResult : outcomeObj) as Record<string, unknown>);
    const missingProof = checkActionPositiveProof(action, detailBody, requestContext);
    if (missingProof) {
      return {
        outcome: "uncertain",
        next: `The approval is marked executed, but positive completion proof for ${action} is missing (${missingProof}).`,
      };
    }
    if (!hasVerifiedSuccessPayload(detailBody)) {
      return {
        outcome: "uncertain",
        next: "The approval is marked executed, but the execution result lacked a verified success payload.",
      };
    }
    if (summaryClassification?.outcome === "uncertain") {
      return summaryClassification;
    }
    return { outcome: "applied" };
  }

  if (isMoneyMovingApprovalAction(action)) {
    return {
      outcome: "uncertain",
      next: `The approval for ${action} is marked executed, but the engine returned no execution summary or detail. Inspect the underlying order or payment operation before assuming completion.`,
    };
  }

  if (outcomeObj?.ok === true) return { outcome: "applied" };
  return {
    outcome: "uncertain",
    next: "The approval is marked executed, but the outcome did not confirm completion.",
  };
}

function approvalStatusTool(engine: Engine): Tool {
  const schema: Schema = { type: "object", additionalProperties: false, properties: { id: { type: "string", format: "uuid", description: "The approval id a pending answer gave" } }, required: ["id"] };
  return {
    name: "commerce_approval_status",
    description: "Where a pending request stands: pending, approved, rejected, executed (the action ran: the outcome is in the answer), failed or expired. Poll it after a write answered pending_approval. Read-only.",
    inputSchema: schema,
    annotations: { title: "approval status", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async run(args) {
      const bad = [...problems(schema, args), ...uuidProblems(schema, args)];
      if (bad.length) return failure({ outcome: "invalid_input", problems: bad, sent: false });
      let a: EngineAnswer;
      try { a = await engine.call({ method: "GET", path: `/approvals/${args.id as string}` }); } catch (e) { return unreachable(e); }
      if (a.status !== 200) return failure({ outcome: "refused", status: a.status, error: a.body });
      if (a.malformedBody !== undefined || !isPlainObject(a.body) || !isPlainObject(a.body.approval)) {
        return failure({ outcome: "uncertain", status: a.status, message: "the engine answered HTTP 200 with a malformed approval status body" });
      }
      const v = a.body.approval;
      const status = nonEmptyString(v.status);
      if (!status) {
        return failure({ outcome: "uncertain", status: a.status, message: "the engine answered HTTP 200 with an approval missing status" });
      }
      const action = nonEmptyString(v.action) ?? "";
      const topResult = "result" in a.body ? a.body.result : undefined;
      let outcome: string;
      let next: string | undefined;
      let isError = false;
      if (status === "executed") {
        const classified = classifyExecutedApprovalOutcome(action, v.outcome, topResult, extractRequestContext(v.params));
        outcome = classified.outcome;
        next = classified.next;
        isError = classified.invalid === true;
      } else if (status === "pending") {
        outcome = "pending_approval";
      } else if (status === "outcome_unknown") {
        outcome = "uncertain";
      } else if (PENDING_STATUSES.has(status.toLowerCase())) {
        outcome = "pending";
      } else {
        outcome = status;
      }
      const resultPayload = topResult !== undefined ? topResult : v.outcome;
      const responsePayload = {
        outcome, action: v.action, status,
        receipt: { requestId: v.id, link: engine.link(`/approvals/${v.id}`) },
        approval: { level: v.level, reason: v.reason, approver: v.approverId, decisionNote: v.decisionNote, decidedAt: v.decidedAt, expiresAt: v.expiresAt },
        ...(resultPayload ? { result: resultPayload } : {}),
        ...(next ? { next } : {}),
      };
      return isError ? failure(responsePayload) : { content: text(responsePayload) };
    },
  };
}

const DOMAINS: [Toolset, RegExp][] = [
  ["analytics", /^(reports?|metrics|pixel)/],
  ["discounts", /^(discount|gift_card)/],
  ["customers", /^(customer|loyalty|email|waitlist)/],
  ["content", /^(article|blog|page|menu|redirect|content|landing_page|brand|translation|polic(y|ies))/],
  ["orders", /^(order|draft_order|fulfillment|shipping_label|returns?(_list|$)|payment|reconcile|abandoned_checkout|checkout_link|subscription|digital_grant|packing_slip)/],
  ["catalog", /^(product|variant|price|scheduled_price|collection|bundle|inventory|low_stock|location|purchase_order|metafield|metaobject|file|staged_upload|digital_asset|selling_plan_group|tags|search|filter)/],
];

export const CORE: ReadonlySet<string> = new Set([
  "commerce_products_list", "commerce_products_get", "commerce_inventory_list", "commerce_low_stock_list", "commerce_locations_list",
  "commerce_orders_list", "commerce_orders_get", "commerce_order_timeline", "commerce_orders_suggested_refund", "commerce_returns_list",
  "commerce_customers_list", "commerce_customers_get", "commerce_discounts_list", "commerce_shop_details",
  "commerce_metrics_get", "commerce_reports_overview", "commerce_reports_sales_over_time", "commerce_approvals_list", "commerce_approval_status",
  "cm_product_create", "cm_product_update", "cm_variant_update", "cm_price_set",
  "cm_inventory_set", "cm_inventory_adjust", "cm_inventory_set_threshold",
  "cm_order_update", "cm_order_comment_add", "cm_order_cancel", "cm_order_close", "cm_fulfillment_create", "cm_payment_refund",
  "cm_return_create", "cm_return_approve", "cm_draft_order_create", "cm_draft_order_complete",
  "cm_customer_create", "cm_customer_update", "cm_customer_comment_add", "cm_discount_create", "cm_discount_update",
]);

export function toolsetOf(name: string, actions: ReadonlyMap<string, string>): Toolset {
  const action = actions.get(name);
  const domain = action ? action.split(".")[1] : name.replace(/^(commerce|cm)_/, "");
  return DOMAINS.find(([, pattern]) => pattern.test(domain))?.[0] ?? "settings";
}

export type Scope = { toolsets: readonly Toolset[]; readOnly: boolean };
const EVERY_TOOL: Scope = { toolsets: ["all"], readOnly: false };

export function buildTools(manifest: OperatorManifest, engine: Engine, scope: Scope = EVERY_TOOL): Built {
  const actions = new Map(manifest.writes.map((w) => [w.tool, w.action]));
  const wanted = new Set(scope.toolsets);
  const inScope = (t: Tool) => (!scope.readOnly || t.annotations.readOnlyHint)
    && (wanted.has("all") || t.name === "commerce_approval_status" || (wanted.has("core") && CORE.has(t.name)) || wanted.has(toolsetOf(t.name, actions)));
  const tools = [
    ...manifest.writes.map((w) => writeTool(engine, w)),
    ...manifest.reads.filter((r) => !NOT_TOOLS.has(r.tool)).map((r) => readTool(engine, r)),
    approvalStatusTool(engine),
    ...(engine.previewShopifyProfile ? [shopifyProfileTool(engine.previewShopifyProfile)] : []),
  ].filter(inScope);
  return { tools, byName: new Map(tools.map((t) => [t.name, t])) };
}
