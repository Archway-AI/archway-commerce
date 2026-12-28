// Packing slips include customer details and custom templates, so the policy blocks external resources.
import { afterEach, expect, test, vi } from "vitest";
import { GET } from "../../src/app/api/packing-slips/route.ts";
import { buildPackingSlipCsp, parseMediaOrigins } from "../../src/lib/csp.ts";

vi.mock("../../src/lib/principal.ts", () => ({
  getServerSession: async () => ({ key: "test-key", principal: { orgId: "fixture-org" } }),
  routeSession: async () => ({ key: "test-key", principal: { orgId: "fixture-org" } }),
}));

afterEach(() => vi.unstubAllGlobals());

const directives = (csp: string) => Object.fromEntries(csp.split(";").map((d) => d.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));

test("the slip's policy allows no script and no host: images from this origin and inline only", () => {
  const d = directives(buildPackingSlipCsp([]));
  expect(d["default-src"]).toEqual(["'none'"]);
  expect(d["img-src"]).toEqual(["'self'", "data:"]);
  expect(d["style-src"]).toEqual(["'unsafe-inline'"]);
  for (const name of ["object-src", "base-uri", "form-action"]) expect(d[name]).toEqual(["'none'"]);
  expect(d["frame-ancestors"]).toEqual(["'none'"]);
  expect(d["script-src"]).toBeUndefined();
  expect(buildPackingSlipCsp([])).not.toMatch(/https?:|\*|unsafe-eval/);
});

test("the media origins the deployment names are added, and nothing else gets in", () => {
  expect(parseMediaOrigins("https://abc.public.blob.vercel-storage.com, https://cdn.example.com/, http://localhost:4755")).toEqual([
    "https://abc.public.blob.vercel-storage.com", "https://cdn.example.com", "http://localhost:4755",
  ]);
  expect(parseMediaOrigins("https://cdn.example.com/path, ftp://x.example, https://user@x.example, *, https:, javascript:alert(1), 'self'")).toEqual([]);
  expect(directives(buildPackingSlipCsp(["https://cdn.example.com"]))["img-src"]).toEqual(["'self'", "data:", "https://cdn.example.com"]);
});

test("the page the admin serves carries that policy and no referrer", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("<!doctype html><p>slip</p>", { status: 200, headers: { "content-type": "text/html" } })));
  const res = await GET(new Request("https://admin.example.test/api/packing-slips?orders=1001"));
  expect(res.status).toBe(200);
  const csp = res.headers.get("content-security-policy") ?? "";
  expect(directives(csp)["img-src"]).toEqual(["'self'", "data:"]);
  expect(csp).toMatch(/default-src 'none'/);
  expect(csp).not.toMatch(/https:/);
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
});

test("print invoice fetches one authenticated order as script-free, private HTML", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response("<h1>INV-#1001</h1>"));
  vi.stubGlobal("fetch", fetch);
  const res = await GET(new Request("https://admin.example.test/api/packing-slips?document=invoice&orders=1001"));
  expect(String(fetch.mock.calls[0]?.[0])).toMatch(/\/orgs\/fixture-org\/orders\/1001\/invoice$/);
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer test-key");
  expect(await res.text()).toContain("INV-#1001");
  expect(res.headers.get("content-security-policy")).toBe(buildPackingSlipCsp());
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
});

test("only single order slip failures return to that order and access refusals stay visible", async () => {
  let status = 503;
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "Unavailable" }, { status })));
  const print = (query: string) => GET(new Request(`https://admin.example.test/api/packing-slips?orders=${query}`));
  const result = await print("1001&fromOrder=1");
  expect(result.status).toBe(303);
  expect(result.headers.get("location")).toBe("/orders/1001?packingSlips=failed");
  expect(result.headers.get("cache-control")).toBe("no-store");
  for (const query of ["1001", "1001,1002&fromOrder=1", "1001&document=invoice&fromOrder=1"]) {
    expect((await print(query)).status).toBe(503);
  }
  status = 403;
  const refused = await print("1001&fromOrder=1");
  expect(refused.status).toBe(403);
  expect(refused.headers.has("location")).toBe(false);
});
