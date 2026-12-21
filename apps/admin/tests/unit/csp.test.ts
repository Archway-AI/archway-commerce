import { sidebarPrePaintScript, themePrePaintScript } from "@archwayai/ui/persistence";
// Pin to Next's internal nonce extractor so upgrades catch changes in how the renderer reads our CSP.
import { getScriptNonceFromHeader } from "next/dist/server/app-render/get-script-nonce-from-header.js";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import nextConfig from "../../next.config.ts";
import RootLayout from "../../src/app/layout.tsx";
import { config, proxy } from "../../src/proxy.ts";

vi.mock("next/font/google", () => ({ Geist_Mono: () => ({}), Instrument_Sans: () => ({}) }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-nonce": "layoutNonce" }) }));

const origin = "https://admin.example.test";
const request = (path: string) => proxy(new NextRequest(origin + path, {
  headers: { "x-nonce": "client", "content-security-policy": "script-src 'nonce-client'" },
})).headers;

test("each response enforces a fresh 128-bit nonce and forwards the same policy for Next's scripts", () => {
  const a = request("/sign-in");
  const nonce = a.get("x-middleware-request-x-nonce");
  expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  expect(request("/sign-in").get("x-middleware-request-x-nonce")).not.toBe(nonce);
  const csp = a.get("content-security-policy");
  expect(csp).toBe(a.get("x-middleware-request-content-security-policy"));
  expect(csp?.split("; ").find(d => d.startsWith("script-src "))).toBe(`script-src 'self' 'nonce-${nonce}' 'strict-dynamic'`);
});

test("product videos play from this origin and https storage, and nothing else is loosened for them", () => {
  const directives = request("/products/p1").get("content-security-policy")!.split("; ");
  expect(directives).toContain("media-src 'self' https:");
  expect(directives).toContain("default-src 'self'");
  expect(directives).toContain("frame-ancestors 'none'");
  expect(directives).toContain("object-src 'none'");
  expect(directives.some((d) => d.startsWith("frame-src"))).toBe(false);
});

test("only settings rewrites unknown sections to the 404 page, retaining its nonce policy", () => {
  const headers = request("/settings?section=unknown");
  expect(headers.get("x-middleware-rewrite")).toBe(origin + "/_not-found");
  expect(headers.get("content-security-policy")).toContain("'nonce-");
  for (const path of ["/settings?section=shipping", "/orders?section=unknown"]) {
    expect(request(path).has("x-middleware-rewrite")).toBe(false);
  }
});

test("proxy covers admin pages and APIs except packing slips and static resources", async () => {
  const matches = (url: string) => unstable_doesMiddlewareMatch({ config, url });
  for (const url of ["/", "/sign-in", "/settings", "/api/auth/sign-in", "/api/packing-slips-other"]) expect(matches(url)).toBe(true);
  for (const url of ["/api/packing-slips?orders=1", "/_next/static/chunks/page.js", "/_next/image", "/favicon.ico", "/icon.svg"]) expect(matches(url)).toBe(false);
  const rules = await nextConfig.headers!();
  expect(rules.flatMap(r => r.headers.filter(h => /^Content-Security-Policy/i.test(h.key)).map(() => r.source))).toEqual(["/api/packing-slips"]);
});

test("the root layout passes the forwarded nonce to both pre-paint scripts", async () => {
  const markup = renderToStaticMarkup(await RootLayout({ children: null }));
  for (const script of [sidebarPrePaintScript, themePrePaintScript]) {
    expect(markup).toContain(`<script nonce="layoutNonce">${script}</script>`);
  }
});

test("only development permits eval and neither mode permits inline event handlers", () => {
  for (const mode of ["development", "production"]) {
    vi.stubEnv("NODE_ENV", mode);
    try {
      const response = request("/products");
      const policy = response.get("content-security-policy")!;
      expect(response.has("content-security-policy-report-only")).toBe(false);
      expect(policy).toContain("script-src-attr 'none'");
      const scripts = policy.split("; ").find(d => d.startsWith("script-src "))!;
      expect(scripts.includes("'unsafe-eval'")).toBe(mode === "development");
      expect(scripts).not.toContain("'unsafe-inline'");
      expect(getScriptNonceFromHeader(policy)).toBe(response.get("x-middleware-request-x-nonce"));
    } finally {
      vi.unstubAllEnvs();
    }
  }
});

test("the legacy favicon request resolves to the App Router icon", async () => {
  expect(await nextConfig.rewrites!()).toContainEqual({ source: "/favicon.ico", destination: "/icon.svg" });
});
