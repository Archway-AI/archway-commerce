import { afterEach, expect, test, vi } from "vitest";
import { useConsoleFrame } from "../../src/lib/console-frame.ts";

const hooks = vi.hoisted(() => ({
  update: vi.fn(),
  cleanup: undefined as (() => void) | undefined,
}));
vi.mock("react", () => ({
  useState: () => [null, hooks.update],
  useEffect: (start: () => (() => void) | undefined) => { hooks.cleanup = start(); },
}));

afterEach(() => {
  hooks.cleanup?.();
  hooks.update.mockClear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function stalledRead() {
  vi.useFakeTimers();
  const read = vi.fn((_url: string, { signal }: { signal: AbortSignal }) =>
    new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
  );
  vi.stubGlobal("fetch", read);
  return read;
}

test("a stalled menu read reaches the outage state without a retry", async () => {
  const read = stalledRead();
  expect(useConsoleFrame("first")).toBe("loading");
  await vi.advanceTimersByTimeAsync(4_999);
  expect(hooks.update).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(hooks.update).toHaveBeenCalledWith({ key: "first", state: "unavailable" });
  expect(read).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

test("switching stores cancels the first deadline and a fast answer clears the next", async () => {
  const read = stalledRead();
  useConsoleFrame("first");
  hooks.cleanup?.();
  expect(read.mock.calls[0]![1].signal.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);

  const frame = {
    schema: "archway.console-frame.v1",
    org: { id: "second", name: "Sample", role: "owner" },
    otherOrgs: [], stores: [], apps: [],
    attention: { total: 0, byApp: {}, incomplete: [] },
    links: { home: "/", stores: "/stores", attention: "/", people: null, orgSettings: null, mySettings: "/settings/profile" },
  };
  vi.stubGlobal("fetch", async () => Response.json({ frame, consoleUrl: "https://console.example.test" }));
  useConsoleFrame("second");
  await vi.advanceTimersByTimeAsync(0);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(hooks.update).toHaveBeenCalledTimes(1);
  expect(hooks.update.mock.calls[0]![0]).toMatchObject({ key: "second", state: { links: { home: "https://console.example.test/" } } });
});
