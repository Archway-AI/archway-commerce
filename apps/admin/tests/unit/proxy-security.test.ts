import { afterEach, expect, test, vi } from "vitest";
import { GET, POST } from "../../src/app/api/admin/[...path]/route.ts";
import { POST as signIn } from "../../src/app/api/auth/sign-in/route.ts";
import { POST as inventory } from "../../src/app/api/inv/[...path]/route.ts";
import { GET as slips } from "../../src/app/api/packing-slips/route.ts";
import { register } from "../../src/instrumentation.ts";
import { verifyStaffKey } from "../../src/lib/engine.ts";
import { catalogProxy } from "../../src/lib/inv/catalog-proxy.ts";
import { sessionCookieOptions } from "../../src/lib/session.ts";

vi.mock("../../src/lib/principal.ts", () => ({
  routeSession: async () => ({ key: "test-key", sid: "session-id", principal: { orgId: "fixture-org", role: "owner" } }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const origin = "https://admin.example.test";
const context = (...path: string[]) => ({ params: Promise.resolve({ path }) });
const catalog = catalogProxy("products").POST;

test.each([
  ["sign-in", signIn, 16 * 1024],
  ["admin", POST, 14 * 1024 * 1024],
  ["inventory", inventory, 14 * 1024 * 1024],
  ["catalog", catalog, 14 * 1024 * 1024],
  ["upload", POST, 26 * 1024 * 1024],
] as const)("%s refuses a chunked body one byte over its limit before forwarding", async (name, route, limit) => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({})));
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(limit));
      controller.enqueue(new Uint8Array(1));
      controller.close();
    },
  });
  const init = {
    method: "POST", body, duplex: "half",
    headers: { origin, "content-type": name === "upload" ? "multipart/form-data; boundary=test" : "application/json" },
  };
  const response = await route(new Request(origin, init), name === "upload" ? context("media", "upload") : context("inventory"));
  expect(response.status).toBe(413);
  expect(fetch).not.toHaveBeenCalled();
});

test.each([
  ["admin", () => POST(new Request(origin, { method: "POST", headers: { origin }, body: "{}" }), context("products"))],
  ["inventory", () => inventory(new Request(origin, { method: "POST", headers: { origin }, body: "{}" }), context("inventory"))],
  ["catalog", () => catalog(new Request(origin, { method: "POST", headers: { origin }, body: "{}" }), context("variants"))],
  ["packing slips", () => slips(new Request(origin + "/?orders=42"))],
  ["CSV", () => GET(new Request(origin), context("reports", "sales.csv"))],
  ["upload", () => {
    const body = new FormData();
    body.set("file", new Blob(["example"]), "example.txt");
    return POST(new Request(origin, { method: "POST", headers: { origin }, body }), context("media", "upload"));
  }],
] as const)("%s forwards the session with a deadline and rejects redirects", async (_, run) => {
  const upstream = vi.fn<typeof fetch>(async () => Response.json({}));
  vi.stubGlobal("fetch", upstream);
  expect((await run()).status).toBe(200);
  const init = upstream.mock.calls[0]![1]!;
  expect(new Headers(init.headers).get("x-archway-admin-session")).toBe("session-id");
  expect(init.redirect).toBe("error");
  expect(init.signal).toBeInstanceOf(AbortSignal);
});

test.each(["reports/sales.csv", "orders/export.csv", "finance/payouts/export.csv"])("%s returns a generic JSON error", async path => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>internal</html>", { status: 502, headers: { "content-type": "text/html" } })));
  const response = await GET(new Request(origin), context(...path.split("/")));
  expect(response.status).toBe(502);
  expect(response.headers.get("content-type")).toMatch(/^application\/json/);
  expect(await response.json()).toEqual({ error: "Engine returned HTTP 502" });
});

function productionCookies(baseUrl: string | undefined, vercelEnv?: string) {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("VERCEL_ENV", vercelEnv);
  vi.stubEnv("ADMIN_COOKIE_INSECURE", "1");
  vi.stubEnv("ADMIN_BASE_URL", baseUrl);
}

test.each(["http://127.0.0.1:4956", "http://localhost", "http://[::1]:4956/"])("local production build permits insecure cookies on %s", async baseUrl => {
  productionCookies(baseUrl);
  await expect(register()).resolves.toBeUndefined();
  expect(sessionCookieOptions().secure).toBe(false);
});

test.each([
  [undefined, undefined],
  ["https://admin.example.test", undefined],
  ["http://localhost.example.test", undefined],
  ["http://127.0.0.1@admin.example.test", undefined],
  ["http://127.1", undefined],
  ["http://localhost:99999", undefined],
  ["http://127.0.0.1:4956", "production"],
])("production refuses insecure cookies at startup and issuance for %s (Vercel %s)", async (baseUrl, vercelEnv) => {
  productionCookies(baseUrl, vercelEnv);
  expect(() => sessionCookieOptions()).toThrow(/ADMIN_COOKIE_INSECURE/);
  await expect(register()).rejects.toThrow(/ADMIN_COOKIE_INSECURE/);
});

test("Vercel production refuses insecure cookies even outside a production build", async () => {
  productionCookies("http://localhost", "production");
  vi.stubEnv("NODE_ENV", "development");
  expect(() => sessionCookieOptions()).toThrow(/ADMIN_COOKIE_INSECURE/);
  await expect(register()).rejects.toThrow(/ADMIN_COOKIE_INSECURE/);
});

test("a staff key identity lookup checks its session and never follows a redirect", async () => {
  const upstream = vi.fn<typeof fetch>(async () => Response.json({}, { status: 401 }));
  vi.stubGlobal("fetch", upstream);
  await verifyStaffKey("test-key", "fixture-org", "session-id");
  const init = upstream.mock.calls[0]![1]!;
  expect(new Headers(init.headers).get("x-archway-admin-session")).toBe("session-id");
  expect(init.redirect).toBe("error");
  expect(init.signal).toBeInstanceOf(AbortSignal);
});

test.each([true, false])("order export preserves escaped fields and filters with spreadsheet encoding %s", async spreadsheet => {
  const csv = "name,quantity\r\n'=a,3\r\n";
  const read = vi.fn<(url: string) => Promise<Response>>(async () => new Response(csv, { headers: { "content-type": "text/csv" } }));
  vi.stubGlobal("fetch", read);
  const request = new Request(origin + "?tag=vip" + (spreadsheet ? "&adminEncoding=utf8-bom" : ""));
  const response = await GET(request, context("orders", "export.csv"));
  expect(String(read.mock.calls[0]?.[0])).toMatch(/orders\/export\.csv\?tag=vip$/);
  expect(new Uint8Array(await response.arrayBuffer())).toEqual(new TextEncoder().encode((spreadsheet ? "\uFEFF" : "") + csv));
});
