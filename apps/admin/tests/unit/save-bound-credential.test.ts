import { afterEach, expect, it, vi } from "vitest";
import { saveSeparateCredential } from "../../src/components/save-bound-credential.ts";

const name = "webhooks.storefrontProtectionBypass";
const destination = "https://shop.example/hooks";
const settings = { webhooks: { storefrontUrl: destination } };
const request = { key: "browser-save", settings, expected: { "webhooks.storefrontUrl": destination } };
const page = { settings: request.expected, destinations: { [name]: destination } };
const value = crypto.randomUUID();
afterEach(() => vi.unstubAllGlobals());

it("keeps the replacement until the settings approval executes and retries only the same governed requests", async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ status: "pending_approval", requestId: "destination-approval" }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ approval: { status: "approved" } }))
    .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json(page)).mockRejectedValueOnce(new TypeError("connection failed"))
    .mockResolvedValueOnce(Response.json({ approval: { status: "executed" } }))
    .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json(page)).mockResolvedValueOnce(Response.json({ set: true }));
  vi.stubGlobal("fetch", fetcher);
  const submit = (approvalId?: string) => saveSeparateCredential("hosting", name, value, { ...request, ...(approvalId ? { approvalId } : {}) });
  expect(await submit()).toEqual({ submitted: false, outcome: { kind: "approval", requestId: "destination-approval" } });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect((await submit("destination-approval")).submitted).toBe(false);
  expect(await submit("destination-approval")).toEqual({ submitted: true, outcome: { kind: "saved" } });
  const calls = fetcher.mock.calls;
  const settingsWrites = calls.filter(([url]) => url === "/api/admin/settings");
  const secretWrites = calls.filter(([url]) => url === "/api/admin/settings/secrets");
  expect(settingsWrites).toHaveLength(3);
  expect(secretWrites).toHaveLength(2);
  for (const [, init] of settingsWrites) {
    expect(new Headers(init?.headers).get("idempotency-key")).toBe("browser-save-settings");
    expect(JSON.parse(String(init?.body))).toEqual(settings);
  }
  for (const [, init] of secretWrites) {
    expect(new Headers(init?.headers).get("idempotency-key")).toBe("browser-save-credential");
    expect(JSON.parse(String(init?.body)).destination).toBe(destination);
    expect(JSON.parse(String(init?.body)).value === value).toBe(true);
  }
});

it("keeps the replacement off a destination changed by another save", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({}))
    .mockResolvedValueOnce(Response.json({ ...page, settings: { "webhooks.storefrontUrl": "https://other.example/" } }));
  vi.stubGlobal("fetch", fetcher);
  const result = await saveSeparateCredential("hosting", name, value, request);
  expect(result.submitted).toBe(false);
  expect(result.outcome.kind).toBe("error");
  expect(fetcher).toHaveBeenCalledTimes(2);
});
