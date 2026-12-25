// The tool list, generated from the engine's operator manifest. One tool per governed action (its name, summary and input schema are the
// manifest's), one per read, and `commerce_approval_status`. Nothing here is written per action: a new action in the engine is a new tool at the
// next start-up. A call is validated against the schema, sent through the admin API as the agent key, and answered with what the engine said.
import type { Engine, EngineAnswer } from "./engine.ts";
import { EngineUnreachable } from "./engine.ts";
import { ArgumentError, readRequest, writeRequest } from "./request.ts";
import type { Args } from "./request.ts";
import { problems, uuidProblems } from "./validate.ts";

export type OperatorManifest = {
  version: string;
  writes: { tool: string; action: string; summary: string; inputSchema: Schema; http: { method: string; path: string }; agent_outcome: string; moves_money: boolean; over?: { above: number; level: number; measured?: string } }[];
  reads: { tool: string; method: string; path: string; summary: string }[];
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
const PAGE = {
  limit: { type: "integer", minimum: 1, maximum: 100, description: "Page size, 1 to 100" },
  cursor: { type: "string", description: "pageInfo.nextCursor of the previous page; leave out for the first page" },
};
/** Reads that page, and what else they take. Everything not listed takes only the path's ids. */
const READ_QUERY: Record<string, Record<string, Record<string, unknown>>> = {
  products_list: { ...PAGE, status: { type: "string", enum: ["active", "draft", "archived"] } },
  inventory_list: PAGE,
  metrics_get: {
    from: { type: "string", description: "Start of the reporting window (inclusive), as an ISO 8601 timestamp." },
    to: { type: "string", description: "End of the reporting window (exclusive), as an ISO 8601 timestamp." },
  },
  customers_list: PAGE,
  articles_list: { ...PAGE, blogId: { type: "string" }, handle: { type: "string" }, published: { type: "string", enum: ["true", "false"] } },
  gift_cards_list: { ...PAGE, status: { type: "string", enum: ["active", "disabled"] } },
  returns_list: { ...PAGE, status: { type: "string", enum: ["requested", "open", "declined", "closed"] } },
  orders_list: {
    ...PAGE,
    financial_status: { type: "string" },
    imported: { type: "string", enum: ["true", "false"], description: "true for imported orders only, false to leave out imported orders" },
    created_at_min: { type: "string", description: "ISO 8601" },
    created_at_max: { type: "string", description: "ISO 8601" },
  },
  approvals_list: { status: { type: "string", enum: ["pending", "approved", "rejected", "executed", "failed", "expired", "all"], description: "Default pending" } },
  content_list: { kind: { type: "string" }, status: { type: "string", enum: ["published", "draft"] } },
};
/** Reads that are the engine's own housekeeping, not for an agent's tool list (the manifest itself is how the tools are made). */
const NOT_TOOLS = new Set(["manifest_actions"]);

const text = (value: unknown): ToolResult["content"] => [{ type: "text", text: JSON.stringify(value, null, 2) }];
const failure = (value: unknown): ToolResult => ({ content: text(value), isError: true });

/** The write input schema, with what the engine works out itself no longer asked of the caller. */
function relaxed(schema: Schema): Schema {
  const { $schema: _s, ...rest } = schema as Schema & { $schema?: string };
  const properties = Object.fromEntries(Object.entries(rest.properties ?? {}).map(([k, v]) => [k, DERIVED.includes(k) ? { ...v, description: `${(v.description as string | undefined) ?? "Minor units"}. Optional: the engine reads the stored price itself.` } : v]));
  properties.idempotencyKey = { type: "string", minLength: 1, maxLength: 200, description: "Optional. Send the same key to retry a call that may not have arrived: the engine answers with the first result instead of running it twice. Without it every call is its own." };
  return { ...rest, properties, required: (rest.required ?? []).filter((k) => !DERIVED.includes(k)), additionalProperties: false };
}

const DESTRUCTIVE = /\.(delete|redact|unsubscribe)$/;

function describeWrite(w: OperatorManifest["writes"][number]): string {
  const rule = w.moves_money
    ? "Moves money: it never runs without a person's approval, whatever this agent's key or the action's level."
    : w.agent_outcome === "is proposed: it waits for a person to approve it" ? "By default this is proposed and waits for a person to approve it."
      : "By default this runs and the person the agent acts for is told.";
  const size = w.over ? ` Above ${w.over.above}${w.over.measured ? ` (${w.over.measured})` : ""} it waits for a person.` : "";
  return `${w.summary} ${rule}${size} The answer names the receipt id, or the pending approval to poll with commerce_approval_status.`;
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
    annotations: { title: w.action, readOnlyHint: false, destructiveHint: w.moves_money || DESTRUCTIVE.test(w.action), idempotentHint: false, openWorldHint: false },
    async run(args) {
      const bad = [...problems(schema, args), ...uuidProblems(schema, args)];
      if (bad.length) return failure({ outcome: "invalid_input", action: w.action, problems: bad, sent: false });
      const { idempotencyKey, ...input } = args as Args & { idempotencyKey?: string };
      let call;
      try { call = writeRequest(w, input); } catch (e) {
        if (e instanceof ArgumentError) return failure({ outcome: "invalid_input", action: w.action, problems: [e.message], sent: false });
        throw e;
      }
      let answer: EngineAnswer;
      try {
        answer = await engine.call({ ...call, headers: w.moves_money ? { "x-archway-approval": "required" } : undefined, idempotencyKey });
      } catch (e) { return unreachable(e); }
      return answered(engine, w.action, answer);
    },
  };
}

function unreachable(e: unknown): ToolResult {
  if (e instanceof EngineUnreachable) return failure({ outcome: "engine_unreachable", message: e.message });
  throw e;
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
  const query = READ_QUERY[r.tool] ?? {};
  const schema: Schema = {
    type: "object", additionalProperties: false,
    properties: { ...Object.fromEntries(pathArgs.map((p) => [p, { type: "string", description: p === "idOrNumber" ? "The order's id or its number" : "The id" }])), ...query },
    required: pathArgs,
  };
  const paged = "cursor" in query;
  return {
    name: r.tool.startsWith("cm_") ? r.tool : `commerce_${r.tool}`, description: `${r.summary}${paged ? " Returns pageInfo.nextCursor; pass it as cursor for the next page." : ""} Read-only.`, inputSchema: schema,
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

export function buildTools(manifest: OperatorManifest, engine: Engine): Built {
  const tools = [
    ...manifest.writes.map((w) => writeTool(engine, w)),
    ...manifest.reads.filter((r) => !NOT_TOOLS.has(r.tool)).map((r) => readTool(engine, r)),
    approvalStatusTool(engine),
    ...(engine.previewShopifyProfile ? [shopifyProfileTool(engine.previewShopifyProfile)] : []),
  ];
  return { tools, byName: new Map(tools.map((t) => [t.name, t])) };
}
