// A stand-in for Base's Commerce routes (see base.ts), for tests. Not imported by production code.
// It does its own refusing, the way Base does, so the tests prove that the adapter passes Base's answer on instead of making its own:
//   * a service-account key is refused with POLICY_DENIED (it has no policy subject), and an agent with no named person is too;
//   * an action it has no rule for is refused;
//   * the approver must be a person who is owner or staff, not the requester; with two people required, not the person the agent acts for;
//   * a report on a money action is refused (MONEY_NOT_EXTERNAL): Base runs those itself, at once, when they are approved.
import { randomUUIDv7 } from "node:crypto";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import type { Context } from "hono";

type Actor = { kind: string; id: string; principalId?: string; display: string; role: string; onBehalfOf: string | null };
const personOf = (a: Actor) => a.principalId ?? a.id;
type Req = {
  id: string; orgId: string; action: string; movesMoney: boolean; level: number; actor: Actor; idempotencyKey: string;
  status: "pending" | "approved" | "rejected" | "executed" | "failed"; executedBy: "commerce" | "base"; approverId: string | null; reason: string; twoPeople: boolean;
};
export type FakeRule = { level: 0 | 1 | 2 | 3; twoPeople?: boolean };

/** `ok` answers; the others break the answer the way a real outage would. */
export type FakeMode = "ok" | "reset" | "server-error" | "garbled" | "slow";

export class FakeBase {
  readonly agentKey = "bak_commerce_agent_test";
  readonly serviceKey = "bsk_commerce_service_test";
  mode: FakeMode = "ok";
  readonly rules = new Map<string, FakeRule>();
  readonly requests = new Map<string, Req>();
  /** Request ids Base ran itself (money). */
  readonly ranByBase: string[] = [];
  /** Every call that reached it: `METHOD path`. */
  readonly calls: string[] = [];
  /** Every outcome report it accepted, with the Base request id it was for. */
  readonly reports: { id: string; outcome: Record<string, unknown> }[] = [];
  /** Bends what it says about a request, as a Base with a bug or another version would: the fields to replace in every reply (a key set to undefined is left out). */
  wireOverride: Record<string, unknown> | null = null;
  /** Runs after each preview is answered: a policy that changes between the preview and the request. */
  afterPreview: (() => void) | null = null;
  beforeReport: (() => Promise<void>) | null = null;
  /**
   * Answers the calls whose `METHOD path` (path after /v1/commerce) matches with this exact reply, whatever the request, as Base would for a refusal it
   * words its own way. `text` sends the body as it is (not JSON). Tests use it to prove how the adapter classifies a status: it does not prove Base's wire format.
   */
  force: { match?: RegExp; status: number; body?: unknown; text?: string; times?: number } | null = null;
  /** Answers every preview with a 500 while the requests route still works. */
  failPreview = false;
  /** Takes no notice of `requireApproval` on a request, as a Base that does not know the field yet. */
  ignoresHold = false;
  url = "";
  private server?: ReturnType<typeof serve>;

  async start(): Promise<this> {
    const app = this.app();
    await new Promise<void>((resolve) => { this.server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => { this.url = `http://127.0.0.1:${info.port}`; resolve(); }); });
    return this;
  }
  async stop(): Promise<void> {
    (this.server as unknown as { closeAllConnections?: () => void })?.closeAllConnections?.();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  setRule(orgId: string, action: string, rule: FakeRule) { this.rules.set(`${orgId}:${action}`, rule); }

  /** A person approves in Base's own screen, where Commerce is not asked. */
  approveInBase(requestId: string, approverId: string) {
    const r = this.requests.get(requestId)!;
    r.status = "approved";
    r.approverId = approverId;
    this.runIfMoney(r);
  }

  private runIfMoney(r: Req) {
    if (r.movesMoney && r.status === "approved") { r.status = "executed"; this.ranByBase.push(r.id); }
  }

  private decision(orgId: string, action: string, movesMoney: boolean, actor: Actor): { decision: "allow" | "needs_approval" | "deny"; level: number; reason: string; twoPeople: boolean } | { refused: string } {
    if (actor.kind === "agent" && !actor.onBehalfOf) return { refused: "an agent with no delegating person has no policy subject" };
    const rule = this.rules.get(`${orgId}:${action}`);
    if (!rule) return { refused: `${action} is not declared` };
    if (rule.level === 0) return { refused: `${action} is observe-only` };
    return { decision: rule.level >= 2 ? "allow" : "needs_approval", level: rule.level, reason: `${action} is level ${rule.level}${movesMoney ? " and moves money" : ""}`, twoPeople: rule.twoPeople ?? false };
  }

  private app(): Hono {
    const app = new Hono();
    const refuse = (c: Context, status: 403 | 404 | 409, code: string, message: string) => c.json({ code, message }, status);
    app.use("/v1/commerce/*", async (c, next) => {
      this.calls.push(`${c.req.method} ${new URL(c.req.url).pathname.replace("/v1/commerce", "")}`);
      const forced = this.force;
      if (forced && (!forced.match || forced.match.test(this.calls.at(-1)!))) {
        if (forced.times !== undefined && --forced.times <= 0) this.force = null;
        return forced.text !== undefined ? c.text(forced.text, forced.status as 200) : c.json((forced.body ?? {}) as object, forced.status as 200);
      }
      if (this.mode === "reset") { (c.env as { incoming: { socket: { destroy(): void } } }).incoming.socket.destroy(); return c.body(null); }
      if (this.mode === "server-error") return c.json({ code: "INTERNAL", message: "boom" }, 500);
      if (this.mode === "garbled") return c.text("<html>not json</html>", 200);
      if (this.mode === "slow") await new Promise((resolve) => setTimeout(resolve, 3_000));
      const bearer = /^Bearer (\S+)$/.exec(c.req.header("authorization") ?? "")?.[1];
      if (bearer === this.serviceKey) return refuse(c, 403, "POLICY_DENIED", "a service-account key has no policy subject");
      if (bearer !== this.agentKey) return c.json({ code: "UNAUTHORIZED", message: "unknown key" }, 401);
      await next();
    });

    app.post("/v1/commerce/preview", async (c) => {
      if (this.failPreview) return c.json({ code: "INTERNAL", message: "boom" }, 500);
      const b = await c.req.json();
      const d = this.decision(b.orgId, b.action, b.movesMoney, b.actor);
      const answer = "refused" in d ? { decision: "deny", level: 0, reason: d.refused } : { decision: d.decision, level: d.level, reason: d.reason };
      this.afterPreview?.();
      return c.json(answer);
    });

    app.post("/v1/commerce/requests", async (c) => {
      const b = await c.req.json();
      const existing = [...this.requests.values()].find((r) => r.orgId === b.orgId && r.idempotencyKey === b.idempotencyKey);
      if (existing) return c.json(this.wire(existing));
      const d = this.decision(b.orgId, b.action, b.movesMoney, b.actor);
      if ("refused" in d) return refuse(c, 403, "POLICY_DENIED", d.refused);
      const r: Req = {
        id: `breq_${randomUUIDv7()}`, orgId: b.orgId, action: b.action, movesMoney: b.movesMoney, level: d.level, actor: b.actor, idempotencyKey: b.idempotencyKey,
        status: d.decision === "allow" && !(b.requireApproval && !this.ignoresHold) ? "approved" : "pending", executedBy: b.movesMoney ? "base" : "commerce", approverId: null, reason: d.reason, twoPeople: d.twoPeople,
      };
      this.runIfMoney(r);
      this.requests.set(r.id, r);
      return c.json(this.wire(r), 201);
    });

    app.get("/v1/commerce/requests/:id", (c) => {
      const r = this.requests.get(c.req.param("id"));
      return r ? c.json(this.wire(r)) : refuse(c, 404, "NOT_FOUND", "no such request");
    });

    app.post("/v1/commerce/requests/:id/decide", async (c) => {
      const r = this.requests.get(c.req.param("id"));
      if (!r) return refuse(c, 404, "NOT_FOUND", "no such request");
      const b = await c.req.json();
      const a: Actor = b.approver;
      if (r.status !== "pending") return refuse(c, 409, "ALREADY_DECIDED", `the request is ${r.status}`);
      if (a.kind !== "person" || (a.role !== "owner" && a.role !== "staff")) return refuse(c, 403, "APPROVER_NOT_PERSON", "only a person who is an owner or staff may decide");
      if (personOf(a) === personOf(r.actor)) {
        if (r.actor.kind !== "agent") return refuse(c, 403, "SELF_APPROVAL", "the requester may not decide");
        if (r.twoPeople) return refuse(c, 403, "DELEGATOR_CANNOT_APPROVE", "this needs a second person");
      }
      r.status = b.verdict === "approve" ? "approved" : "rejected";
      r.approverId = a.id;
      this.runIfMoney(r);
      return c.json(this.wire(r));
    });

    app.post("/v1/commerce/requests/:id/report", async (c) => {
      const r = this.requests.get(c.req.param("id"));
      if (!r) return refuse(c, 404, "NOT_FOUND", "no such request");
      if (r.movesMoney) return refuse(c, 409, "MONEY_NOT_EXTERNAL", "an outside system cannot report a money action: Base runs it");
      const b = await c.req.json();
      await this.beforeReport?.();
      if (r.status === "executed" || r.status === "failed") return refuse(c, 409, "ALREADY_SETTLED", "Base has the final outcome");
      if (r.status !== "approved") return refuse(c, 409, "NOT_APPROVED", `the request is ${r.status}`);
      this.reports.push({ id: r.id, outcome: b.outcome });
      // An outcome that is not known leaves the request as it is: Base is still waiting for the end.
      if (b.outcome?.unknown) return c.json(this.wire(r));
      r.status = b.outcome?.ok ? "executed" : "failed";
      return c.json(this.wire(r));
    });
    return app;
  }

  private wire(r: Req) { return { id: r.id, status: r.status, level: r.level, reason: r.reason, executedBy: r.executedBy, approverId: r.approverId, ...this.wireOverride }; }
}
