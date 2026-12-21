import { afterEach, expect, test, vi } from "vitest";
import { POST } from "../../src/app/api/admin/redirects/import/route.ts";

vi.mock("../../src/lib/principal.ts", () => ({
  getServerSession: async () => ({ principal: { orgId: "sample-shop" } }),
  routeSession: async () => ({ principal: { orgId: "sample-shop" } }),
}));
afterEach(() => vi.unstubAllGlobals());

const batchId = "30609044-05c8-4a71-b9ed-e1119697db41";
const row = (number: number) => ({ number, path: `/old-${number}`, target: "/new" });
const post = (numbers: number[], origin = "https://admin.example") => POST(new Request("https://admin.example/api/admin/redirects/import", {
  method: "POST", headers: { origin, "idempotency-key": batchId, "x-archway-approval": "required" },
  body: JSON.stringify({ rows: numbers.map(row) }),
}));

test("confirming rows preserves approval holds and a retried row keeps its own idempotency key", async () => {
  const sent: { key: string | null; approval: string | null }[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    sent.push({ key: headers.get("idempotency-key"), approval: headers.get("x-archway-approval") });
    return Response.json({ status: "pending_approval", requestId: "request-123" }, { status: 202 });
  });
  const res = await post([3, 5]);
  expect((await res.json()).results).toMatchObject([
    { status: 202, pending: { requestId: "request-123" } },
    { status: 202, pending: { requestId: "request-123" } },
  ]);
  await post([5]);
  expect(sent[0]!.key).toBeTruthy();
  expect(sent[0]!.key).not.toBe(sent[1]!.key);
  expect(sent[2]!.key).toBe(sent[1]!.key);
  expect(sent.map(request => request.approval)).toEqual(["required", "required", "required"]);
});

test("a malformed batch or cross-site request writes no redirects", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  expect((await post([2, 2])).status).toBe(400);
  expect((await post(Array.from({ length: 17 }, (_, i) => i + 2))).status).toBe(400);
  expect((await post([2], "https://other.example")).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
});
