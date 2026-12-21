import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  EMPTY_SERVICE_FORM, callbackUrlProblem, createBody, maskedCallback, serviceFormFor, serviceOutcome, serviceRequest, toServiceView, updateBody, validateServiceForm,
  type FulfillmentServiceView, type ServiceForm,
} from "./fulfillment-services-model.ts";

const { fetchEngine, serverSession } = vi.hoisted(() => ({ fetchEngine: vi.fn(), serverSession: vi.fn() }));
vi.mock("../../../../lib/engine.ts", () => ({ engineOrgFetch: fetchEngine }));
vi.mock("../../../../lib/principal.ts", () => ({ getServerSession: serverSession, SessionCheckUnavailable: class extends Error {} }));
const { fulfillmentServiceAction } = await import("./fulfillment-services-actions.ts");

const ID = "0190f5a2-1111-7222-8333-944455556666";
const service = (over: Partial<FulfillmentServiceView> = {}): FulfillmentServiceView => ({
  id: ID, name: "Acme 3PL", handle: "acme-3pl", maskedCallbackUrl: "https://3pl.example.com/…", hasCallback: true, trackingSupport: true,
  fulfillmentOrdersOptIn: true, locationId: "0190f5a2-2222-7222-8333-944455556666", managedByApp: false, active: true, version: 3, ...over,
});
const form = (over: Partial<ServiceForm> = {}): ServiceForm => ({ name: "Acme 3PL", callbackUrl: "", removeCallback: false, trackingSupport: true, fulfillmentOrdersOptIn: true, ...over });

describe("callback URL", () => {
  it.each([
    ["https://3pl.example.com/hook", null],
    ["", null],
    ["http://3pl.example.com/hook", "Enter an address that starts with https://"],
    ["javascript:alert(1)", "Enter an address that starts with https://"],
    ["ftp://3pl.example.com", "Enter an address that starts with https://"],
    ["not a url", "Enter an address that starts with https://"],
  ])("%j → %s", (raw, problem) => expect(callbackUrlProblem(raw)).toBe(problem));

  it("refuses a user name or password in the address", () => {
    expect(callbackUrlProblem("https://user:pass@3pl.example.com/hook")).toMatch(/user name and password/);
    expect(callbackUrlProblem("https://user@3pl.example.com/hook")).toMatch(/user name and password/);
  });

  it("caps the length", () => expect(callbackUrlProblem(`https://a.example.com/${"x".repeat(2048)}`)).toMatch(/2048/));

  it("masks the path and query, which may carry a token", () => {
    expect(maskedCallback("https://3pl.example.com/hook?token=abc")).toBe("https://3pl.example.com/…");
    expect(maskedCallback("https://3pl.example.com")).toBe("https://3pl.example.com");
    expect(maskedCallback("not a url")).toBe("Set");
  });
});

describe("the client view", () => {
  const record = { id: ID, name: "Acme 3PL", handle: "acme-3pl", callbackUrl: "https://3pl.example.com/hook?token=CB_TOKEN", trackingSupport: true,
    fulfillmentOrdersOptIn: true, locationId: "0190f5a2-2222-7222-8333-944455556666", appId: "app-1", active: true, version: 3 };

  it("keeps only allowlisted fields and the masked callback", () => {
    const view = toServiceView({ ...record, legacyId: "77", admin_graphql_api_id: "gid://x", serviceName: "acme", type: "THIRD_PARTY", inventoryManagement: true,
      created: "2026-01-01", updated: "2026-01-02" } as typeof record);
    expect(view).toEqual({ id: ID, name: "Acme 3PL", handle: "acme-3pl", maskedCallbackUrl: "https://3pl.example.com/…", hasCallback: true, trackingSupport: true,
      fulfillmentOrdersOptIn: true, locationId: record.locationId, managedByApp: true, active: true, version: 3 });
    expect(JSON.stringify(view)).not.toMatch(/CB_TOKEN|token=|\/hook/);
  });

  it("says no callback when there is none", () => {
    expect(toServiceView({ ...record, callbackUrl: null })).toMatchObject({ hasCallback: false, maskedCallbackUrl: null });
    expect(toServiceView({ ...record, callbackUrl: "" })).toMatchObject({ hasCallback: false, maskedCallbackUrl: null });
  });

  it("opens the edit form with an empty callback field", () => expect(serviceFormFor(service()).callbackUrl).toBe(""));
});

describe("the service form", () => {
  it("needs a name with a letter or digit", () => {
    expect(validateServiceForm(EMPTY_SERVICE_FORM).name).toBe("Enter a name.");
    expect(validateServiceForm({ ...EMPTY_SERVICE_FORM, name: "---" }).name).toMatch(/letter or digit/);
    expect(validateServiceForm({ ...EMPTY_SERVICE_FORM, name: "x".repeat(256) }).name).toMatch(/255/);
    expect(validateServiceForm({ ...EMPTY_SERVICE_FORM, name: "Acme" })).toEqual({});
    expect(validateServiceForm({ ...EMPTY_SERVICE_FORM, name: "Acme", callbackUrl: "http://x.example.com" }).callbackUrl).toBeDefined();
  });

  it("creates with a trimmed name and leaves a blank callback out", () => {
    expect(createBody(form({ name: " Acme ", callbackUrl: "  ", trackingSupport: false }))).toEqual({ name: "Acme", trackingSupport: false, fulfillmentOrdersOptIn: true });
    expect(createBody(form({ name: "Acme", callbackUrl: "https://a.example.com", fulfillmentOrdersOptIn: false })).callbackUrl).toBe("https://a.example.com");
  });

  it("updates the changed fields with the version read", () => {
    const s = service();
    expect(updateBody(s, form())).toBeNull();
    expect(updateBody(s, form({ name: "Acme West", trackingSupport: false }))).toEqual({ name: "Acme West", trackingSupport: false, expectedVersion: 3 });
  });

  it("sends callbackUrl only for a typed replacement, or an explicit removal of a set one", () => {
    expect(updateBody(service(), form({ name: "Renamed" }))).toEqual({ name: "Renamed", expectedVersion: 3 });
    expect(updateBody(service(), form({ callbackUrl: " https://new.example.com " }))).toEqual({ callbackUrl: "https://new.example.com", expectedVersion: 3 });
    expect(updateBody(service(), form({ removeCallback: true }))).toEqual({ callbackUrl: null, expectedVersion: 3 });
    expect(updateBody(service({ hasCallback: false, maskedCallbackUrl: null }), form({ removeCallback: true }))).toBeNull();
    expect(updateBody(service(), form({ removeCallback: true, callbackUrl: "https://new.example.com" }))).toEqual({ callbackUrl: "https://new.example.com", expectedVersion: 3 });
  });
});

describe("requests", () => {
  it("turns each operation into one engine request", () => {
    expect(serviceRequest({ kind: "create", form: { ...EMPTY_SERVICE_FORM, name: "Acme" }, idempotencyKey: "k" }))
      .toEqual({ method: "POST", path: "/fulfillment-services", body: { name: "Acme", trackingSupport: true, fulfillmentOrdersOptIn: true }, idempotencyKey: "k" });
    expect(serviceRequest({ kind: "update", service: service(), form: form({ name: "B" }) }))
      .toEqual({ method: "PATCH", path: `/fulfillment-services/${ID}`, body: { name: "B", expectedVersion: 3 } });
    expect(serviceRequest({ kind: "delete", id: ID })).toEqual({ method: "DELETE", path: `/fulfillment-services/${ID}` });
  });

  it("refuses what the browser should not be able to send", () => {
    expect(serviceRequest({ kind: "delete", id: "../settings" })).toEqual({ problem: "Unknown fulfillment service." });
    expect(serviceRequest({ kind: "create", form: { ...EMPTY_SERVICE_FORM, name: "A", callbackUrl: "https://u:p@x.example.com" }, idempotencyKey: "k" })).toHaveProperty("problem");
    expect(serviceRequest({ kind: "update", service: { ...service(), id: "x/y" }, form: { ...EMPTY_SERVICE_FORM, name: "A" } })).toEqual({ problem: "Unknown fulfillment service." });
  });

  it("reads the engine's answers", () => {
    expect(serviceOutcome({ ok: true, pendingApproval: null })).toEqual({ kind: "saved" });
    expect(serviceOutcome({ ok: true, pendingApproval: { requestId: "req-2" } })).toEqual({ kind: "approval", requestId: "req-2" });
    expect(serviceOutcome({ ok: false, status: 409, error: "Version conflict. The current version is 4" })).toEqual({ kind: "conflict" });
    const taken = serviceOutcome({ ok: false, status: 409, error: 'a fulfilment service with the handle "acme" already exists', userErrors: [{ field: ["name"], message: 'a fulfilment service with the handle "acme" already exists' }] });
    expect(taken).toMatchObject({ kind: "error", message: expect.stringContaining("already exists"), fields: { name: expect.stringContaining("already exists") } });
    expect(serviceOutcome({ ok: false, status: 403, error: "Forbidden" })).toMatchObject({ kind: "error", message: expect.stringContaining("Ask a store owner") });
    expect(serviceOutcome({ ok: false, status: 400, error: "x", userErrors: [{ field: ["callbackUrl"], message: "callbackUrl may not name a private or local host" }] }))
      .toMatchObject({ kind: "error", fields: { callbackUrl: "callbackUrl may not name a private or local host" } });
  });
});

describe("the server action", () => {
  const person = { key: "k", sid: "s", exp: 0, principal: { role: "owner", orgId: "o" } };
  beforeEach(() => { fetchEngine.mockReset(); serverSession.mockReset(); serverSession.mockResolvedValue(person); });

  it("creates a service with its idempotency key", async () => {
    fetchEngine.mockResolvedValue({ ok: true, status: 201, data: {}, pendingApproval: null, governanceRequestId: null });
    const outcome = await fulfillmentServiceAction({ kind: "create", form: form({ name: "Acme", callbackUrl: "https://a.example.com/x", fulfillmentOrdersOptIn: false }), idempotencyKey: "idem-1" });
    expect(outcome).toEqual({ kind: "saved" });
    expect(fetchEngine).toHaveBeenCalledWith(person, "/fulfillment-services", {
      method: "POST", body: { name: "Acme", callbackUrl: "https://a.example.com/x", trackingSupport: true, fulfillmentOrdersOptIn: false }, idempotencyKey: "idem-1",
    });
  });

  it("edits with the version and deletes by id", async () => {
    fetchEngine.mockResolvedValue({ ok: true, status: 200, data: {}, pendingApproval: null, governanceRequestId: null });
    await fulfillmentServiceAction({ kind: "update", service: service(), form: form({ fulfillmentOrdersOptIn: false }) });
    expect(fetchEngine).toHaveBeenLastCalledWith(person, `/fulfillment-services/${ID}`, { method: "PATCH", body: { fulfillmentOrdersOptIn: false, expectedVersion: 3 } });
    await fulfillmentServiceAction({ kind: "delete", id: ID });
    expect(fetchEngine).toHaveBeenLastCalledWith(person, `/fulfillment-services/${ID}`, { method: "DELETE" });
  });

  it("passes on a pending approval, a refusal and a conflict", async () => {
    fetchEngine.mockResolvedValueOnce({ ok: true, status: 202, data: {}, pendingApproval: { status: "pending_approval", requestId: "req-7", level: 1, reason: "", approvals: "" }, governanceRequestId: "req-7" });
    expect(await fulfillmentServiceAction({ kind: "delete", id: ID })).toEqual({ kind: "approval", requestId: "req-7" });
    fetchEngine.mockResolvedValueOnce({ ok: false, status: 403, error: "forbidden", governanceRequestId: null });
    expect(await fulfillmentServiceAction({ kind: "delete", id: ID })).toMatchObject({ kind: "error" });
    fetchEngine.mockResolvedValueOnce({ ok: false, status: 409, error: "Version conflict. The current version is 4", governanceRequestId: null });
    expect(await fulfillmentServiceAction({ kind: "delete", id: ID })).toEqual({ kind: "conflict" });
  });

  it("sends nothing for an invalid form, a signed-out browser or an agent key", async () => {
    expect(await fulfillmentServiceAction({ kind: "create", form: { ...EMPTY_SERVICE_FORM, name: "A", callbackUrl: "http://a.example.com" }, idempotencyKey: "k" })).toMatchObject({ kind: "error" });
    serverSession.mockResolvedValueOnce(null);
    expect(await fulfillmentServiceAction({ kind: "delete", id: ID })).toMatchObject({ kind: "error", message: expect.stringContaining("Sign in") });
    serverSession.mockResolvedValueOnce({ ...person, principal: { role: "agent", orgId: "o" } });
    expect(await fulfillmentServiceAction({ kind: "delete", id: ID })).toMatchObject({ kind: "error", message: expect.stringContaining("Agent") });
    expect(fetchEngine).not.toHaveBeenCalled();
  });
});
