import { beforeEach, describe, expect, it, vi } from "vitest";

// The server action is the one door between the webhook screens and the engine, so what it does with each kind of answer is tested here with the engine mocked.
const engineOrgFetch = vi.fn();
const getServerSession = vi.fn();
vi.mock("../../src/lib/engine.ts", () => ({ engineOrgFetch: (...args: unknown[]) => engineOrgFetch(...args) }));
vi.mock("../../src/lib/principal.ts", () => ({ getServerSession: () => getServerSession() }));

const { webhookAction } = await import("../../src/app/(admin)/settings/notifications/webhooks/actions.ts");

const SESSION = { key: "cmk_x", principal: { orgId: "org-1", role: "owner" }, exp: Date.now() + 1000 };
const VALUES = { topic: "orders/create", callbackUrl: "https://hooks.example.com/orders", name: "", includeFields: "", filter: "" };

beforeEach(() => {
  engineOrgFetch.mockReset();
  getServerSession.mockReset();
  getServerSession.mockResolvedValue(SESSION);
});

describe("webhookAction", () => {
  it("refuses without a session and never reaches the engine", async () => {
    getServerSession.mockResolvedValue(null);
    const res = await webhookAction({ kind: "secret" });
    expect(res).toEqual({ ok: false, notice: { kind: "error", message: "Your session ended. Sign in again." } });
    expect(engineOrgFetch).not.toHaveBeenCalled();
  });

  it("refuses an id that is not a number before the engine is called", async () => {
    const res = await webhookAction({ kind: "remove", id: "1/../approvals" });
    expect(res).toEqual({ ok: false, notice: { kind: "error", message: "That webhook is not valid." } });
    expect(engineOrgFetch).not.toHaveBeenCalled();
  });

  it("sends a create with its idempotency key and returns the engine's body", async () => {
    engineOrgFetch.mockResolvedValue({ ok: true, status: 201, data: { webhookSubscription: { id: "gid://shopify/WebhookSubscription/1" } }, pendingApproval: null, governanceRequestId: null });
    const res = await webhookAction({ kind: "create", values: VALUES, idempotencyKey: "key-1" });
    expect(res).toEqual({ ok: true, data: { webhookSubscription: { id: "gid://shopify/WebhookSubscription/1" } } });
    expect(engineOrgFetch).toHaveBeenCalledWith(SESSION, "/webhooks", {
      method: "POST",
      body: { topic: "orders/create", webhookSubscription: { callbackUrl: "https://hooks.example.com/orders", includeFields: [], format: "JSON" } },
      idempotencyKey: "key-1",
    });
  });

  it("turns a write that waits for approval into a pending notice", async () => {
    engineOrgFetch.mockResolvedValue({
      ok: true,
      status: 202,
      data: { status: "pending_approval", requestId: "r-1" },
      pendingApproval: { status: "pending_approval", requestId: "r-1", level: 1, reason: "needs an owner", approvals: "/approvals/r-1" },
      governanceRequestId: "r-1",
    });
    expect(await webhookAction({ kind: "update", id: "7", values: VALUES })).toEqual({ ok: false, notice: { kind: "pending" } });
  });

  it("turns a refusal into a plain sentence and a stale version into a conflict", async () => {
    engineOrgFetch.mockResolvedValue({ ok: false, status: 400, error: "callbackUrl must be an https address", governanceRequestId: null });
    expect(await webhookAction({ kind: "create", values: VALUES, idempotencyKey: "k" })).toEqual({ ok: false, notice: { kind: "error", message: "URL must be an https address" } });
    engineOrgFetch.mockResolvedValue({ ok: false, status: 409, error: "This item changed since you opened it", governanceRequestId: null });
    expect(await webhookAction({ kind: "update", id: "7", values: VALUES })).toEqual({ ok: false, notice: { kind: "conflict" } });
    engineOrgFetch.mockResolvedValue({ ok: false, status: 403, error: "Only an owner can read the webhook signing secret", governanceRequestId: null });
    expect(await webhookAction({ kind: "secret" })).toEqual({ ok: false, notice: { kind: "error", message: "Only an owner can do this." } });
  });
});
