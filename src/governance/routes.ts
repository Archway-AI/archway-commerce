// The approvals API, under /admin/v1/orgs/:orgId (mounted by adminRoutes, after its authentication):
//
//   GET  /approvals?status=pending            the requests that wait for a person (or `all`, or any one status)
//   GET  /approvals/:id                       one request, with its parameters and outcome
//   POST /approvals/:id/approve  {note?}      a person approves; an approved action that Commerce runs runs now, once
//   POST /approvals/:id/reject   {note?}      a person rejects it
//   POST /approvals/:id/execute               runs an approved request that has not run (in base mode: one approved in Base's own screen)
//
// Who may approve is the port's rule, the same in both modes: a person who is an owner or staff, in this org, and not the one who asked. In base mode
// Base makes that decision and the shared admin token is refused here as everywhere.
import { Hono } from "hono";
import type { Context } from "hono";
import { uuid, WriteError } from "../admin/input.ts";
import { withOrg } from "../db/org-scope.ts";
import { hasBearer } from "../http/bearer.ts";
import { readBoundedText } from "../http/body.ts";
import { respondError } from "../http/errors.ts";
import { MAX_ADMIN_BODY_BYTES } from "../http/query-budget.ts";
import { isAction } from "./actions.ts";
import { actorFor, viewOf } from "./http.ts";
import { expireDue, listRequests } from "./ledger.ts";
import type { ListRequestsFilter } from "./ledger.ts";
import { GovernanceError } from "./port.ts";
import type { RequestStatus } from "./port.ts";
import { decideAndRun, runApproved, shownBody } from "./run.ts";
import type { Governed, GovRuntime } from "./run.ts";

const param = (c: Context, name: string) => c.req.param(name) ?? "";
const STATUSES: readonly string[] = ["pending", "approved", "rejected", "executed", "failed", "expired", "outcome_unknown", "closed"];
const MAX_FILTER_LEN = 128;

function parseListFilter(c: Context): ListRequestsFilter | null {
  const rawAction = c.req.query("action");
  const rawOrderId = c.req.query("orderId");
  const rawTargetId = c.req.query("targetId");
  if (rawAction === undefined && rawOrderId === undefined && rawTargetId === undefined) return null;

  const filter: ListRequestsFilter = {};
  if (rawAction !== undefined) {
    const trimmed = rawAction.trim();
    if (!trimmed || trimmed.length > MAX_FILTER_LEN || trimmed.includes("\0") || !isAction(trimmed)) {
      throw new GovernanceError(400, "bad_action", "action must be a known governed action name");
    }
    filter.action = trimmed;
  }
  if (rawOrderId !== undefined) {
    const trimmed = rawOrderId.trim();
    if (!trimmed || trimmed.length > MAX_FILTER_LEN || trimmed.includes("\0")) {
      throw new GovernanceError(400, "bad_filter", "orderId must be a non-empty order reference");
    }
    filter.orderId = trimmed;
  }
  if (rawTargetId !== undefined) {
    const trimmed = rawTargetId.trim();
    if (!trimmed || trimmed.length > MAX_FILTER_LEN || trimmed.includes("\0")) {
      throw new GovernanceError(400, "bad_filter", "targetId must be a non-empty resource reference");
    }
    filter.targetId = trimmed;
  }
  return Object.keys(filter).length > 0 ? filter : null;
}

export function governanceRoutes(rt: GovRuntime): Hono {
  const app = new Hono();
  const org = "/admin/v1/orgs/:orgId";

  const guarded = (run: (c: Context, orgId: string) => Promise<Response>) => async (c: Context) => {
    try {
      return await run(c, uuid(c.req.param("orgId"), "orgId"));
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  };

  /** What the caller sees after a decision or a run: the request as it now stands, and what the action answered when it ran. */
  const answer = (c: Context, out: Governed) => {
    c.header("x-governance-request", out.request.id);
    const result = out.kind === "executed"
      ? {
        status: out.result.status,
        body: shownBody(out.result),
        ...(out.request.action === "cm.payment.refund" ? {} : { onceFields: Object.keys(out.result.once ?? {}) }),
      }
      : out.kind === "ended" && out.result
        ? out.result
        : undefined;
    return c.json({ approval: viewOf(out.request), ...(result ? { result } : {}), ...(out.kind === "waiting" ? { message: out.message } : {}) });
  };

  app.get(`${org}/approvals`, guarded(async (c, orgId) => {
    const status = c.req.query("status") ?? "pending";
    if (status !== "all" && !STATUSES.includes(status)) throw new GovernanceError(400, "bad_status", `status must be all or one of ${STATUSES.join(", ")}`);
    const targetStatus = status === "all" ? undefined : (status as RequestStatus);
    const filter = parseListFilter(c);
    const list = filter
      ? await withOrg(orgId, async () => {
        await expireDue(rt.db, orgId, rt.gov.mode, new Date());
        return listRequests(rt.db, orgId, targetStatus, filter);
      })
      : await rt.gov.list(orgId, targetStatus);
    return c.json({ approvals: list.map(viewOf) });
  }));

  app.get(`${org}/approvals/count`, guarded(async (c, orgId) => {
    const status = c.req.query("status") ?? "pending";
    if (status !== "all" && !STATUSES.includes(status)) throw new GovernanceError(400, "bad_status", `status must be all or one of ${STATUSES.join(", ")}`);
    const target = status === "all" ? undefined : (status as RequestStatus);
    const count = rt.gov.count ? await rt.gov.count(orgId, target) : (await rt.gov.list(orgId, target)).length;
    return c.json({ count });
  }));

  app.get(`${org}/approvals/:id`, guarded(async (c, orgId) => c.json({ approval: viewOf(await rt.gov.get(orgId, param(c, "id"))) })));

  const decision = (verdict: "approve" | "reject") => guarded(async (c, orgId) => {
    const approver = { ...actorFor(rt, c, true), orgId };
    const text = await readBoundedText(c.req.raw, MAX_ADMIN_BODY_BYTES);
    if (text === null) throw new WriteError(413, `the request body is too large (the limit is ${MAX_ADMIN_BODY_BYTES} bytes)`);
    let note: string | undefined;
    if (text.trim()) {
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { throw new GovernanceError(400, "bad_body", "the body must be JSON"); }
      const n = (parsed as { note?: unknown } | null)?.note;
      if (n !== undefined && (typeof n !== "string" || n.length > 500)) throw new GovernanceError(400, "bad_body", "note must be text of at most 500 characters");
      note = n as string | undefined;
    }
    return answer(c, await decideAndRun(rt, orgId, param(c, "id"), approver, verdict, note));
  });
  app.post(`${org}/approvals/:id/approve`, decision("approve"));
  app.post(`${org}/approvals/:id/reject`, decision("reject"));

  app.post(`${org}/approvals/:id/execute`, guarded(async (c, orgId) => {
    const by = actorFor(rt, c, true);
    return answer(c, await runApproved(rt, orgId, param(c, "id"), by));
  }));

  return app;
}

export const OUTCOME_CRON_PATH = "/internal/governance/deliver-outcomes";

export function outcomeCronRoutes(rt: GovRuntime, cronSecret: string | undefined, orgId?: string): Hono {
  const app = new Hono();
  app.on(["GET", "POST"], OUTCOME_CRON_PATH, async (c) => {
    if (!hasBearer(c.req.header("authorization"), cronSecret)) return c.json({ error: "unauthorized" }, 401);
    c.header("Cache-Control", "no-store");
    if (!rt.gov.deliverOutcomes) return c.json({ enabled: false, claimed: 0, delivered: 0, retrying: 0, refused: 0 });
    return c.json({ enabled: true, ...(await rt.gov.deliverOutcomes({ orgId })) });
  });
  return app;
}
