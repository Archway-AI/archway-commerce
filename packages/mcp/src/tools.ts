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
      return classifyWriteAnswer(engine, w.action, answer, idempotencyKey);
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

const FAILED_STATUSES = new Set(["failed", "error", "refused", "rejected", "denied", "expired"]);
const FINANCIAL_FAILED_STATUSES = new Set([...FAILED_STATUSES, "declined", "canceled", "cancelled"]);
const UNCERTAIN_CONFLICT_CODES = new Set(["in_progress", "executed_by_base", "idempotency_conflict"]);
const PENDING_STATUSES = new Set([
  "pending", "processing", "queued", "reconciling", "accepted", "in_progress", "submitted", "requires_action", "requires_capture",
]);
const FINANCIAL_SETTLED_STATUSES = new Set([
  "succeeded", "success", "completed", "confirmed", "paid", "settled", "captured", "voided", "refunded", "ok",
]);
const SETTLED_STATUSES = new Set([
  ...FINANCIAL_SETTLED_STATUSES, "executed", "applied", "active", "draft", "archived", "open", "closed",
  "cancelled", "canceled", "partially_refunded", "fulfilled", "unfulfilled", "approved", "declined",
]);
const NESTED_ASYNC_KEYS = ["refund", "payment", "transaction", "operation", "job", "transfer"] as const;
const NESTED_FINANCIAL_KEYS = ["refund", "payment", "transaction"] as const;
const NON_EMPTY_ID_KEYS = new Set(["id", "requestId", "operationId", "auditId", "deletedId"]);
const SUCCESS_PAYLOAD_KEYS = new Set([
  "id", "requestId", "operationId", "auditId", "version", "digest", "deletedId", "deletedIds", "count", "revoked", "revokedCount",
  "data", "result", "order", "orders", "refund", "refunds", "payment", "payments", "transaction", "transactions",
  "product", "products", "variant", "variants", "collection", "collections", "customer", "customers",
  "discount", "discounts", "giftCard", "gift_card", "fulfillment", "fulfillments", "return", "returns",
  "draftOrder", "draft_order", "inventory", "level", "levels", "location", "locations",
  "page", "blog", "article", "menu", "redirect", "metafield", "metafields", "metaobject", "file", "files",
  "webhook", "subscription", "contract", "draft", "shop", "settings", "theme", "blocks", "filters",
  "policy", "policies", "market", "markets", "channel", "zone", "rate", "rates", "profile", "package",
  "label", "shipment", "transfer", "purchaseOrder", "segment", "savedSearch", "pixel", "function",
  "validation", "transform", "customization", "bundle", "asset", "grant", "run", "job", "approval",
  "comment", "tag", "tags", "translations", "entries", "entry", "balance", "credit", "debit",
  "checkout", "checkoutLink", "link", "session", "url", "domain", "key", "keys", "app", "installation",
  "preference", "report", "plan", "rules", "items", "rows", "nodes", "edges", "changes", "applied",
  "code", "codes", "line", "lines", "address", "addresses", "handle", "title",
]);

function lowerString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function hasNestedUserErrors(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasNestedUserErrors(item, depth + 1));
  }
  const obj = value as Record<string, unknown>;
  if (Array.isArray(obj.userErrors) && obj.userErrors.length > 0) return true;
  if (Array.isArray(obj.errors) && obj.errors.length > 0) return true;
  for (const child of Object.values(obj)) {
    if (child !== null && typeof child === "object" && hasNestedUserErrors(child, depth + 1)) {
      return true;
    }
  }
  return false;
}

function conflictCodeOf(body: Record<string, unknown>): string | null {
  for (const candidate of [lowerString(body.code), lowerString(body.error)]) {
    if (candidate && UNCERTAIN_CONFLICT_CODES.has(candidate)) return candidate;
  }
  return null;
}

function hasExplicitError(body: Record<string, unknown>, action: string): boolean {
  if (body.ok === false || body.success === false) return true;
  if (body.error !== undefined && body.error !== null && body.error !== false && (typeof body.error !== "string" || body.error.trim().length > 0)) {
    return true;
  }
  if (Array.isArray(body.errors) && body.errors.length > 0) return true;
  if (Array.isArray(body.userErrors) && body.userErrors.length > 0) return true;
  if (hasNestedUserErrors(body.data) || hasNestedUserErrors(body.result)) return true;
  const topStatus = lowerString(body.status);
  const topState = lowerString(body.state);
  if (topStatus && (FAILED_STATUSES.has(topStatus) || (topStatus === "declined" && !action.endsWith(".decline")))) return true;
  if (topState && (FAILED_STATUSES.has(topState) || (topState === "declined" && !action.endsWith(".decline")))) return true;
  for (const key of NESTED_ASYNC_KEYS) {
    const nested = body[key];
    if (!isPlainObject(nested)) continue;
    const nestedStatus = lowerString(nested.status);
    const nestedState = lowerString(nested.state);
    if (nestedStatus && FINANCIAL_FAILED_STATUSES.has(nestedStatus)) return true;
    if (nestedState && FINANCIAL_FAILED_STATUSES.has(nestedState)) return true;
  }
  return false;
}

function hasPendingSignal(status: number, body: Record<string, unknown>): boolean {
  if (status === 202) return true;
  const topStatus = lowerString(body.status);
  const topState = lowerString(body.state);
  if (topStatus && PENDING_STATUSES.has(topStatus)) return true;
  if (topState && (PENDING_STATUSES.has(topState) || topState === "needs_manual_resolution")) return true;
  for (const key of NESTED_ASYNC_KEYS) {
    const nested = body[key];
    if (!isPlainObject(nested)) continue;
    const nestedStatus = lowerString(nested.status);
    const nestedState = lowerString(nested.state);
    if (nestedStatus && (PENDING_STATUSES.has(nestedStatus) || nestedStatus === "needs_manual_resolution")) return true;
    if (nestedState && (PENDING_STATUSES.has(nestedState) || nestedState === "needs_manual_resolution")) return true;
  }
  return false;
}

function hasUnsettledFinancialStatus(body: Record<string, unknown>): string | null {
  const topStatus = lowerString(body.status);
  const topState = lowerString(body.state);
  if (topStatus === "unknown") return "status=unknown";
  if (topState === "unknown") return "state=unknown";
  for (const key of NESTED_FINANCIAL_KEYS) {
    const nested = body[key];
    if (!isPlainObject(nested)) continue;
    const nestedState = lowerString(nested.state);
    if (nestedState === "unknown") return `${key}.state=unknown`;
    if (nestedState && !FINANCIAL_SETTLED_STATUSES.has(nestedState)) return `${key}.state=${nestedState}`;
    if (nested.status === null) return `${key}.status=null`;
    const nestedStatus = lowerString(nested.status);
    if (!nestedStatus) return `${key}.status=missing`;
    if (!FINANCIAL_SETTLED_STATUSES.has(nestedStatus)) return `${key}.status=${nestedStatus}`;
  }
  return null;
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
    if (value === undefined || value === null) continue;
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
  if (hasExplicitError(body, action)) {
    return failure({ outcome: "refused", action, status: a.status, receipt, idempotencyKey, error: body });
  }

  const topStatus = lowerString(body.status);
  if (topStatus === "pending_approval") {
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

  const explicitApprovalId = nonEmptyString(body.approvalId);
  if (topStatus === "needs_approval" || explicitApprovalId) {
    return {
      content: text({
        outcome: "needs_approval",
        action,
        status: a.status,
        approvalId: explicitApprovalId ?? nonEmptyString(body.requestId) ?? nonEmptyString(a.governanceRequest),
        receipt,
        idempotencyKey,
        result: body,
        next: "Approval is required before this write executes. Poll commerce_approval_status once approved; keep the same idempotencyKey.",
      }),
    };
  }

  if (hasPendingSignal(a.status, body)) {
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

  const unsettled = hasUnsettledFinancialStatus(body);
  if (unsettled) {
    return uncertainWrite(engine, action, idempotencyKey, {
      status: a.status,
      governanceRequest: a.governanceRequest,
      message: `the engine answered HTTP ${a.status} with unverified status (${unsettled}); the write outcome could not be confirmed.`,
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
      const status = String(v.status);
      return { content: text({
        outcome: status === "executed" ? "applied" : status === "pending" ? "pending_approval" : status, action: v.action, status,
        receipt: { requestId: v.id, link: engine.link(`/approvals/${v.id}`) },
        approval: { level: v.level, reason: v.reason, approver: v.approverId, decisionNote: v.decisionNote, decidedAt: v.decidedAt, expiresAt: v.expiresAt },
        ...(v.outcome ? { result: v.outcome } : {}),
      }) };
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
