import { afterEach, expect, test, vi } from "vitest";
import { DELETE, GET, PATCH, POST, PUT } from "../../src/app/api/admin/[...path]/route.ts";

vi.mock("../../src/lib/principal.ts", () => ({
  getServerSession: async () => ({ key: "test-key", principal: { orgId: "fixture-org" } }),
  routeSession: async () => ({ key: "test-key", principal: { orgId: "fixture-org" } }),
}));

afterEach(() => vi.unstubAllGlobals());

const post = (headers: Record<string, string> = {}) => POST(new Request("https://admin.example.test/api/admin/products", {
  method: "POST", headers: { origin: "https://admin.example.test", ...headers }, body: "{}",
}), { params: Promise.resolve({ path: ["products"] }) });

test("proxy forwards the requested approval hold and preserves refusal of invalid values", async () => {
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    const approval = new Headers(init.headers).get("x-archway-approval");
    if (approval === "required") return Response.json({ status: "pending_approval" }, { status: 202 });
    if (approval !== null) return Response.json({ error: "Invalid approval header", code: "bad_approval_header" }, { status: 400 });
    return Response.json({}, { status: 201 });
  }));
  expect((await post({ "x-archway-approval": "required" })).status).toBe(202);
  const invalid = await post({ "x-archway-approval": "require" });
  expect(invalid.status).toBe(400);
  expect(await invalid.json()).toMatchObject({ code: "bad_approval_header" });
});

test("proxy preserves structured validation errors", async () => {
  const userErrors = [{ field: ["product", "status"], message: "Invalid status", code: "INVALID" }];
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Invalid status", userErrors }, { status: 400 })));
  const response = await post();
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ userErrors });
});

const call = (method: string, path: string[]) => {
  const handler = { GET, POST, PUT, DELETE }[method as "GET"];
  return handler(new Request(`https://admin.example.test/api/admin/${path.join("/")}`, {
    method, headers: { origin: "https://admin.example.test" }, ...(method === "GET" ? {} : { body: "{}" }),
  }), { params: Promise.resolve({ path }) });
};

test("the order edit flow reaches the engine through the proxy: begin, add item, preview, commit, collect the balance", async () => {
  const seen: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => { seen.push(`${init.method ?? "GET"} ${new URL(url).pathname.replace(/^.*\/orgs\/[^/]+/, "")}`); return Response.json({}, { status: 200 }); }));
  const flow: [string, string[]][] = [
    ["POST", ["orders", "1001", "edit-sessions"]],
    ["GET", ["orders", "1001", "edit-sessions"]],
    ["GET", ["edit-sessions", "s1"]],
    ["POST", ["edit-sessions", "s1", "variants"]],
    ["PUT", ["edit-sessions", "s1", "line-items", "l1", "quantity"]],
    ["POST", ["edit-sessions", "s1", "commit"]],
    ["POST", ["edit-sessions", "s1", "discard"]],
    ["POST", ["order-edits", "e1", "payment-link"]],
    ["POST", ["order-edits", "e1", "mark-paid"]],
  ];
  for (const [method, path] of flow) {
    const response = await call(method, path);
    expect(response.status, `${method} /${path.join("/")}`).toBe(200);
  }
  expect(seen).toHaveLength(flow.length);
  expect(seen[3]).toBe("POST /edit-sessions/s1/variants");
});

test("a prefix the engine does not expose to the admin is still refused", async () => {
  vi.stubGlobal("fetch", vi.fn());
  expect((await call("GET", ["not-a-thing"])).status).toBe(403);
});

test("every fix-lane prefix reaches the engine: notifications, return policy, refunds, finance CSVs", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } })));
  const routes: [string, string[]][] = [
    ["GET", ["notifications", "order_confirmation"]], // NTF2
    ["PUT", ["notifications", "order_confirmation"]],
    ["POST", ["notifications", "order_confirmation", "preview"]],
    ["POST", ["notifications", "order_confirmation", "revert"]],
    ["POST", ["notifications", "order_confirmation", "test-email"]],
    ["GET", ["return-policy"]], // RET2
    ["PUT", ["return-policy"]],
    ["POST", ["orders", "o1", "refunds", "suggest"]], // REF2
    ["POST", ["orders", "o1", "refunds"]],
  ];
  for (const [method, path] of routes) expect((await call(method, path)).status, `${method} /${path.join("/")}`).toBe(200);
  // FIN1: only the two CSV downloads go through the proxy; every other finance read stays server-side.
  vi.stubGlobal("fetch", vi.fn(async () => new Response("id\n", { status: 200, headers: { "content-type": "text/csv" } })));
  expect((await call("GET", ["finance", "payouts", "export.csv"])).status).toBe(200);
  expect((await call("GET", ["finance", "payouts", "p1", "transactions.csv"])).status).toBe(200);
  expect((await call("GET", ["finance", "summary"])).status).toBe(403);
});

test("a throttled platform check tells the admin client when to retry", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Too many tests" }, {
    status: 429, headers: { "Retry-After": "17" },
  })));
  const path = ["settings-pages", "email", "test-send"];
  const response = await POST(new Request(`https://admin.example.test/api/admin/${path.join("/")}`, {
    method: "POST", headers: { origin: "https://admin.example.test" }, body: "{}",
  }), { params: Promise.resolve({ path }) });
  expect(response.status).toBe(429);
  expect(response.headers.get("Retry-After")).toBe("17");
});

test("CSV downloads time out after 30 seconds only while waiting for headers", async () => {
  vi.useFakeTimers();
  // Native AbortSignal.timeout uses a clock outside Vitest's fake timers.
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  try {
    const download = () => call("GET", ["finance", "payouts", "export.csv"]);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>()
      .mockImplementationOnce((_, init) => new Promise((_, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
      }))
      .mockImplementationOnce(async (_, init) => new Response(new ReadableStream({
        start(controller) {
          setTimeout(() => {
            if (init!.signal!.aborted) return controller.error(init!.signal!.reason);
            controller.enqueue(new TextEncoder().encode("id\n1\n"));
            controller.close();
          }, 31_000);
        },
      }))));

    const stalled = download();
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await stalled).status).toBe(503);

    const response = await download();
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await response.text()).toBe("id\n1\n");
  } finally {
    timeout.mockRestore();
    vi.useRealTimers();
  }
});

test.each([202, 409])("bulk edits forward the selected rows and preserve HTTP %i", async (status) => {
  const rows = [{ productId: "p1", expectedProductVersion: 3, title: "Updated" }];
  const result = status === 202 ? { status: "pending_approval" } : { error: "Version conflict" };
  const upstream = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => Response.json(result, { status }));
  vi.stubGlobal("fetch", upstream);
  const response = await POST(new Request("https://admin.example.test/api/admin/products/bulk-edit", {
    method: "POST", headers: { origin: "https://admin.example.test" }, body: JSON.stringify({ rows }),
  }), { params: Promise.resolve({ path: ["products", "bulk-edit"] }) });
  expect(response.status).toBe(status);
  expect(await response.json()).toMatchObject(result);
  const [url, init] = upstream.mock.calls[0]!;
  expect(new URL(url).pathname).toBe("/admin/v1/orgs/fixture-org/products/bulk-edit");
  expect(init.method).toBe("POST");
  expect(JSON.parse(String(init.body))).toEqual({ rows });
});

test("an engine 204 stays bodyless through the settings route", async () => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 204, headers: { "x-governance-request": "r" } }));
  const response = await PATCH(new Request("https://admin.example.test/api/admin/shop", {
    method: "PATCH", headers: { origin: "https://admin.example.test" }, body: "{}",
  }), { params: Promise.resolve({ path: ["shop"] }) });
  expect(response.status).toBe(204);
  expect(response.body).toBeNull();
  expect(response.headers.get("x-governance-request")).toBe("r");
});
