import { afterEach, expect, it, vi } from "vitest";
import { settingsWrite, type SettingsRetry } from "../../src/lib/settings-write.ts";

afterEach(() => { vi.unstubAllGlobals(); });

it("replays the same key when a location write loses its reply, then starts a new submission", async () => {
  const keys: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    keys.push(new Headers(init.headers).get("idempotency-key") ?? "");
    if (keys.length === 1) throw new TypeError("Connection lost");
    return Response.json({ location: { id: "1" } }, { status: 201 });
  });
  const retry: SettingsRetry = { current: null };
  const add = () => settingsWrite("/locations", { method: "POST", body: { name: "Pier" } }, retry);
  expect((await add()).kind).toBe("error");
  expect((await add()).kind).toBe("ok");
  await add();
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[1]);
});

it("changes keys for a different market or payload and clears one after confirmed approval or refusal", async () => {
  const keys: string[] = [];
  const responses = [
    new Response(null, { status: 502 }), new Response("truncated"), new Response(null, { status: 503 }),
    Response.json({ status: "pending_approval" }, { status: 202 }), Response.json({ error: "Invalid" }, { status: 400 }),
    Response.json({}),
  ];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    keys.push(new Headers(init.headers).get("idempotency-key") ?? "");
    return responses.shift();
  });
  const retry: SettingsRetry = { current: null };
  const edit = (id: string, code: string) => settingsWrite(`/markets/${id}`, { method: "PATCH", body: { webPresence: { defaultLocale: code } } }, retry);
  expect((await edit("1", "ES")).kind).toBe("error");
  expect((await edit("1", "FR")).kind).toBe("error");
  expect((await edit("2", "FR")).kind).toBe("error");
  expect((await edit("2", "FR")).kind).toBe("pending");
  expect((await edit("2", "FR")).kind).toBe("error");
  expect((await edit("2", "FR")).kind).toBe("ok");
  expect(keys[2]).toBe(keys[3]);
  expect(new Set(keys).size).toBe(5);
});

it("keeps the key when the engine answers 409 in_progress, and says the outcome is unknown", async () => {
  const keys: string[] = [];
  const responses = [
    Response.json({ error: "in_progress", requestId: "r1", message: "this request is being run by another call" }, { status: 409 }),
    Response.json({ location: { id: "1" } }, { status: 201 }),
  ];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    keys.push(new Headers(init.headers).get("idempotency-key") ?? "");
    return responses.shift();
  });
  const retry: SettingsRetry = { current: null };
  const add = () => settingsWrite("/locations", { method: "POST", body: { name: "Pier" } }, retry);
  const first = await add();
  expect(first.kind).toBe("error");
  if (first.kind === "error") expect(first.message).toMatch(/may have been saved/i);
  expect(retry.current?.key).toBe(keys[0]);
  expect((await add()).kind).toBe("ok");
  expect(keys[1]).toBe(keys[0]);
  expect(retry.current).toBeNull();
});

it("clears the key on a definite 409 (a version conflict or a duplicate), where the engine did not run the write", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ error: "This item changed since you opened it (version)" }, { status: 409 }));
  const retry: SettingsRetry = { current: null };
  expect((await settingsWrite("/markets/1", { method: "PATCH", body: {} }, retry)).kind).toBe("conflict");
  expect(retry.current).toBeNull();
});

it("does not say the store could not be reached when a reply is lost, because the engine may have saved the change", async () => {
  vi.stubGlobal("fetch", async () => { throw new TypeError("Connection lost"); });
  const retry: SettingsRetry = { current: null };
  for (const result of [
    await settingsWrite("/locations", { method: "POST", body: { name: "Pier" } }, retry),
    await settingsWrite("/locations", { method: "POST", body: { name: "Pier" } }),
  ]) {
    expect(result.kind).toBe("error");
    if (result.kind !== "error") continue;
    expect(result.message).not.toMatch(/could not be reached/i);
    expect(result.message).toMatch(/may have been saved/i);
  }
  expect(retry.current).not.toBeNull();
});

it("preserves a payment request after a refused retry", async () => {
  const retry: SettingsRetry = { current: null };
  const answers = [408, 403, 200];
  const keys: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    keys.push(new Headers(init.headers).get("idempotency-key") ?? "");
    return Response.json({}, { status: answers.shift()! });
  });
  const send = () => settingsWrite("/payments/routing-rules", { body: { priority: 2 } }, retry);
  expect((await send()).kind).toBe("error");
  expect((await send()).kind).toBe("error");
  expect((await send()).kind).toBe("ok");
  expect(new Set(keys).size).toBe(1);
  expect(retry.current).toBeNull();
});
