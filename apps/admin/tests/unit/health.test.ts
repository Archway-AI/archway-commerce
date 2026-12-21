import { afterEach, expect, test, vi } from "vitest";
import { GET } from "../../src/app/api/health/route.ts";

afterEach(() => vi.unstubAllGlobals());

test("health answers without a session or an engine call and is never cached", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);

  const response = GET();

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.text()).toBe('{"ok":true}');
  expect(fetch).not.toHaveBeenCalled();
});
