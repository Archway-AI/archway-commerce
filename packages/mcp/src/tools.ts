// The tool list, generated from the engine's operator manifest. One tool per governed action (its name, summary and input schema are the
// manifest's), one per read, and `commerce_approval_status`. Nothing here is written per action: a new action in the engine is a new tool at the
// next start-up. A call is validated against the schema, sent through the admin API as the agent key, and answered with what the engine said.
import type { Engine, EngineAnswer } from "./engine.ts";
import { EngineUnreachable } from "./engine.ts";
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

const DERIVED = ["fromMinor", "toMinor"];
/** Reads that are the engine's own housekeeping, not for an agent's tool list (the manifest itself is how the tools are made). */
const NOT_TOOLS = new Set(["manifest_actions"]);

const text = (value: unknown): ToolResult["content"] => [{ type: "text", text: JSON.stringify(value, null, 2) }];
const failure = (value: unknown): ToolResult => ({ content: text(value), isError: true });

/** What the engine accepts as an Idempotency-Key (src/governance/http.ts). */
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

/** The write input schema, with what the engine works out itself no longer asked of the caller. */
function relaxed(schema: Schema): Schema {
  const { $schema: _s, ...rest } = schema as Schema & { $schema?: string };
  const properties = Object.fromEntries(Object.entries(rest.properties ?? {}).map(([k, v]) => [k, DERIVED.includes(k) ? { ...v, description: `${(v.description as string | undefined) ?? "Minor units"}. Optional: the engine reads the stored price itself.` } : v]));
  properties.idempotencyKey = { type: "string", minLength: 1, maxLength: 200, pattern: IDEMPOTENCY_KEY.source, description: IDEMPOTENCY_KEY_RULE };
  return { ...rest, properties, required: [...(rest.required ?? []).filter((k) => !DERIVED.includes(k)), "idempotencyKey"], additionalProperties: false };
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

/** What a pending answer tells an agent: which request, why, and who can decide it. */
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

function writeTool(engine: Engine, w: OperatorManifest["writes"][number]): Tool {
  const schema = relaxed(w.inputSchema);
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
      } catch (e) { return unreachable(e, idempotencyKey); }
      return answered(engine, w.action, answer);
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

function answered(engine: Engine, action: string, a: EngineAnswer): ToolResult {
  const body = a.body && typeof a.body === "object" ? (a.body as Record<string, unknown>) : { message: a.body };
  const receipt = a.governanceRequest ? { requestId: a.governanceRequest, link: engine.link(`/approvals/${a.governanceRequest}`) } : null;
  if (a.status === 202 && body.status === "pending_approval") return { content: text({ ...pending(engine, action, body), receipt }) };
  if (a.status >= 200 && a.status < 300) return { content: text({ outcome: "applied", action, receipt, result: body }) };
  // The engine's own words (error, code, userErrors) stay as they came.
  return failure({ outcome: "refused", action, status: a.status, receipt, error: body });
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
      if (a.status >= 200 && a.status < 300) return { content: text({ outcome: "read", result: a.body }) };
      return failure({ outcome: "refused", status: a.status, error: a.body });
    },
  };
}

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
        // A failed provider read could echo connection details. Suppress its body, including transport errors.
        if (status !== 200 || !body || typeof body !== "object" || "profile" in body || !("plan" in body)) {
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
      const v = (a.body as { approval: Record<string, any> }).approval;
      const status = v.status as string;
      return { content: text({
        outcome: status === "executed" ? "applied" : status === "pending" ? "pending_approval" : status, action: v.action, status,
        receipt: { requestId: v.id, link: engine.link(`/approvals/${v.id}`) },
        approval: { level: v.level, reason: v.reason, approver: v.approverId, decisionNote: v.decisionNote, decidedAt: v.decidedAt, expiresAt: v.expiresAt },
        ...(v.outcome ? { result: v.outcome } : {}),
      }) };
    },
  };
}

/** Which toolset a tool's domain (an action's second segment, or a read's name) belongs to; the first match wins and anything else is settings. */
const DOMAINS: [Toolset, RegExp][] = [
  ["analytics", /^(reports?|metrics|pixel)/],
  ["discounts", /^(discount|gift_card)/],
  ["customers", /^(customer|loyalty|email|waitlist)/],
  ["content", /^(article|blog|page|menu|redirect|content|landing_page|brand|translation|polic(y|ies))/],
  ["orders", /^(order|draft_order|fulfillment|shipping_label|returns?(_list|$)|payment|reconcile|abandoned_checkout|checkout_link|subscription|digital_grant|packing_slip)/],
  ["catalog", /^(product|variant|price|scheduled_price|collection|bundle|inventory|low_stock|location|purchase_order|metafield|metaobject|file|staged_upload|digital_asset|selling_plan_group|tags|search|filter)/],
];

/** What an agent in a small tool budget (Cursor, OpenAI clients, Claude Desktop) reaches for: catalog, stock, orders, customers, metrics and approvals. */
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

/** The domain toolset of a tool name: `cm_<domain>_<verb>` for writes, `commerce_<read>` for reads. */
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
