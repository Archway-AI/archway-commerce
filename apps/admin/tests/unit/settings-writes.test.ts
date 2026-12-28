import { setHeldScope } from "../../src/lib/held-request.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { useConfirmedWrite } from "../../src/components/use-confirmed-write.ts";
import { saveSettings, usePartSave, useSettingsForm } from "../../src/components/settings-kit.tsx";
import { settingsWrite } from "../../src/lib/settings-write.ts";

afterEach(() => vi.unstubAllGlobals());

function writes() {
  let hooks!: { save: ReturnType<typeof usePartSave>; write: ReturnType<typeof useConfirmedWrite> };
  function Form() {
    hooks = { save: usePartSave(), write: useConfirmedWrite() };
    return null;
  }
  renderToStaticMarkup(createElement(Form));
  return hooks;
}

const steps = ["Details", "Processing", "Accounts"].map(label => ({ label, keys: [label], path: "/" + label, body: { version: 1 } }));

it("stops at a refusal and identifies saved, refused and unsent parts", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({ error: "Invalid" }, { status: 400 }));
  vi.stubGlobal("fetch", fetch);
  const answer = await writes().save(steps);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(answer.parts).toEqual(["Details saved", "Processing refused", "Accounts not sent"]);
  expect(answer.applied).toEqual(["Details"]);
});

it("keeps going after uncertainty and preserves a refused retry", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const { save } = writes();
  for (const status of [503, 403]) {
    fetch.mockResolvedValueOnce(Response.json({}, { status })).mockResolvedValueOnce(Response.json({}));
    expect((await save(steps.slice(0, 2))).parts).toEqual(["Details unconfirmed", "Processing saved"]);
  }
  expect(fetch.mock.calls[2]![1].headers).toEqual(fetch.mock.calls[0]![1].headers);
});

it.each([200, 201, 202, 204])("handles an empty %i reply across settings writes", async status => {
  vi.stubGlobal("fetch", async () => new Response(null, { status }));
  const options = { method: "PATCH", body: {} };
  expect.soft((await saveSettings("/shop", "PATCH", {})).kind).toBe(status === 204 ? "saved" : "error");
  expect.soft((await writes().write("/shop", options)).ok).toBe(false);
  expect.soft((await settingsWrite("/shop", options)).kind).toBe(status === 204 ? "ok" : "error");
  expect.soft((await settingsWrite("/shop", options, { current: null })).kind).toBe(status === 204 ? "ok" : "error");
});

it("keeps a truncated reply uncertain", async () => {
  vi.stubGlobal("fetch", async () => new Response("{"));
  expect((await saveSettings("/shop", "PATCH", {})).kind).toBe("error");
  expect((await writes().write("/shop", { method: "PATCH" })).ok).toBe(false);
});

it("explains both an uncertain save and the next refusal", async () => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("Lost"))
    .mockResolvedValueOnce(Response.json({ error: "Invalid rule" }, { status: 400 })));
  const result = await writes().save(steps);
  expect(result.parts).toEqual(["Details unconfirmed", "Processing refused", "Accounts not sent"]);
  expect(result).toMatchObject({ kind: "error", message: expect.stringMatching(/may have been saved.*Invalid rule/) });
});

it("reuses only the pending change in this store and releases a rejected request", async () => {
  const storage = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  });
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ status: "pending_approval", requestId: "r" }, { status: 202 }));
  vi.stubGlobal("fetch", fetch);
  const send = (scope: string, display = "Example name") => {
    setHeldScope(scope);
    return writes().write("/keys", { method: "POST", body: { display } });
  };
  try {
    await send("one");
    expect(storage.size).toBe(1);
    expect(JSON.stringify([...storage])).not.toContain("Example name");
    await send("two");
    fetch.mockResolvedValueOnce(detail("pending")).mockResolvedValueOnce(Response.json({ error: "request_rejected" }, { status: 409, headers: { "x-governance-request": "r" } }));
    expect((await send("one")).ok).toBe(false);
    await send("one");
    fetch.mockResolvedValueOnce(detail("pending"));
    const blocked = await send("one", "Another name");
    expect(blocked.pending).toMatchObject({ requestId: "r", reason: expect.stringMatching(/not sent/i) });
    fetch.mockResolvedValueOnce(detail("approved"));
    await send("one");
    const keys = fetch.mock.calls.filter(([, init]) => init?.method !== "GET").map(([, init]) => new Headers(init?.headers).get("idempotency-key"));
    expect(keys[0]).toBeTruthy();
    expect(keys[2]).toBe(keys[0]);
    expect(keys).toHaveLength(5);
    expect(keys[4]).toBe(keys[3]);
    expect(new Set(keys).size).toBe(3);
    fetch.mockResolvedValueOnce(detail("executed"));
    await send("one", "Another name");
    expect(fetch.mock.calls.at(-1)?.[1]?.body).toContain("Another name");
  } finally {
    setHeldScope("");
  }
});

it("keeps a late approval with the store that sent it", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ status: "pending_approval", requestId: "later" }, { status: 202 }));
  vi.stubGlobal("fetch", fetch);
  const send = () => writes().write("/keys/late/revoke", { method: "POST", body: {} });
  try {
    setHeldScope("first");
    const first = send();
    setHeldScope("second");
    await first;
    await send();
    setHeldScope("first");
    fetch.mockResolvedValueOnce(detail("pending", "later"));
    await send();
    const keys = fetch.mock.calls.filter(([, init]) => init?.method !== "GET").map(([, init]) => new Headers(init?.headers).get("idempotency-key"));
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[0]).toBe(keys[2]);
  } finally {
    setHeldScope("");
  }
});

function detail(status: string, id = "r") {
  return Response.json({ approval: { id, status } });
}

it.each(["executed", "rejected", "expired", "failed", "closed", "pending", "approved", "outcome_unknown"])("checks a %s approval before repeating a change", async status => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ status: "pending_approval", requestId: "r" }, { status: 202 }))
    .mockResolvedValueOnce(detail(status)).mockResolvedValueOnce(Response.json({ changed: true }));
  vi.stubGlobal("fetch", fetch);
  const send = () => writes().write("/access/" + status, { method: "PATCH", body: {} });
  await send();
  await send();
  expect(fetch.mock.calls[1]).toMatchObject(["/api/admin/approvals/r", { method: "GET" }]);
  const key = (i: number) => fetch.mock.calls[i]![1].headers["idempotency-key"];
  expect(key(2) === key(0)).toBe(["pending", "approved", "outcome_unknown"].includes(status));
});

it("does not write on a lost or mismatched approval read and lets the user retry", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ status: "pending_approval", requestId: "r" }, { status: 202 }))
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(detail("executed", "other"))
    .mockResolvedValueOnce(detail("approved")).mockResolvedValueOnce(Response.json({ changed: true }));
  vi.stubGlobal("fetch", fetch);
  const send = () => writes().write("/check", { method: "PATCH" });
  await send();
  for (let i = 0; i < 2; i++) expect((await send()).error).toMatch(/not sent.*try again/i);
  expect((await send()).ok).toBe(true);
  expect(fetch.mock.calls.map(([, init]) => init.method)).toEqual(["PATCH", "GET", "GET", "GET", "PATCH"]);
  expect(fetch.mock.calls[4]![1].headers).toEqual(fetch.mock.calls[0]![1].headers);
});

it.each([403, 502])("distinguishes gateway status %i across settings editors", async status => {
  vi.stubGlobal("fetch", async () => new Response("<html>Gateway</html>", { status }));
  const options = { method: "PATCH", body: {} };
  const reply = await writes().write("/rules", options);
  expect(reply.error).toMatch(status === 403 ? /refused/i : /may have gone through/i);
  const answer = await settingsWrite("/rules", options);
  expect(answer).toMatchObject({ kind: "error", message: expect.stringMatching(status === 403 ? /refused/i : /may have been saved/i) });
  expect((await writes().save(steps)).parts?.[0]).toBe(status === 403 ? "Details refused" : "Details unconfirmed");
});

it("explains a failed access request on the current page", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ error: "request_failed" }, { status: 409 }));
  const result = await writes().write("/access", { method: "PATCH" });
  expect(result.error).toMatch(/Reload the page/i);
});

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));

it.each([true, false])("submits unchanged destination fields only with a replacement (%s)", async hasReplacement => {
  const save = vi.fn().mockResolvedValue({ kind: "saved" });
  let submit!: () => Promise<void>;
  function Editor() {
    submit = useSettingsForm({ host: "example.org" }, save, { hasReplacement }).submit;
    return null;
  }
  renderToStaticMarkup(createElement(Editor));
  await Promise.all([submit(), submit()]);
  expect(save).toHaveBeenCalledTimes(hasReplacement ? 1 : 0);
  if (hasReplacement) expect(save).toHaveBeenCalledWith({ host: "example.org" }, []);
});

it("starts a new request after a missing approval", async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ status: "pending_approval", requestId: "r" }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ error: "Not found" }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ changed: true }));
  vi.stubGlobal("fetch", fetch);
  const send = () => writes().write("/missing", { method: "PATCH" });
  await send();
  expect((await send()).ok).toBe(true);
  expect(fetch.mock.calls[2]![1].headers).not.toEqual(fetch.mock.calls[0]![1].headers);
});
