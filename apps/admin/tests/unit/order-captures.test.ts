import { afterEach, expect, it, vi } from "vitest";
import { captureOrder } from "../../src/components/order-captures.tsx";

afterEach(() => vi.unstubAllGlobals());

it("retries the same capture with the original request and rejects an unrelated answer", async () => {
  const send = vi.fn().mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(Response.json({ order: { id: "another" } }))
    .mockResolvedValueOnce(Response.json({ order: { id: "selected" } }));
  vi.stubGlobal("fetch", send);
  await expect(captureOrder("selected", "same")).rejects.toThrow("offline");
  await expect(captureOrder("selected", "same")).rejects.toThrow("Unconfirmed");
  expect((await captureOrder("selected", "same")).ok).toBe(true);
  for (const [url, init] of send.mock.calls) {
    expect(url).toBe("/api/admin/orders/selected/capture");
    expect(init.headers["idempotency-key"]).toBe("same");
    expect(init.body).toBe("{}");
  }
});
