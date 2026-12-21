// The same-origin check compares the scheme too: an http: Origin on a request that came over https is another origin.
import { expect, test } from "vitest";
import { isSameOriginRequest } from "../../src/lib/same-origin.ts";

test("an http: Origin is refused on a request that came over https, directly or through a proxy", () => {
  const req = (url: string, headers: Record<string, string>) => new Request(url, { method: "POST", headers });
  expect(isSameOriginRequest(req("https://admin.example.com/api/admin/orders", { host: "admin.example.com", origin: "http://admin.example.com" }))).toBe(false);
  expect(isSameOriginRequest(req("http://admin.example.com/api/admin/orders", { host: "admin.example.com", origin: "http://admin.example.com", "x-forwarded-proto": "https" }))).toBe(false);
  // The header's value is a scheme, which is case-insensitive.
  for (const proto of ["HTTPS", "Https", " https , http"]) {
    expect(isSameOriginRequest(req("http://admin.example.com/api/admin/orders", { host: "admin.example.com", origin: "http://admin.example.com", "x-forwarded-proto": proto })), proto).toBe(false);
  }
  // Unchanged: the same scheme, and a plain-http development server.
  expect(isSameOriginRequest(req("https://admin.example.com/api/admin/orders", { host: "admin.example.com", origin: "https://admin.example.com" }))).toBe(true);
  expect(isSameOriginRequest(req("http://127.0.0.1:3713/api/admin/orders", { host: "127.0.0.1:3713", origin: "http://127.0.0.1:3713" }))).toBe(true);
  expect(isSameOriginRequest(req("http://admin.example.com/api/admin/orders", { host: "admin.example.com", origin: "https://admin.example.com", "x-forwarded-proto": "https" }))).toBe(true);
});

test("writes require a same-origin signal and can fall back to Referer", () => {
  const check = (headers: Record<string, string>) => isSameOriginRequest(new Request("https://admin.example.com/api", { method: "POST", headers }));
  expect(check({})).toBe(false);
  expect(check({ referer: "https://admin.example.com/orders" })).toBe(true);
  expect(check({ referer: "https://other.example.com/orders" })).toBe(false);
  expect(check({ referer: "invalid" })).toBe(false);
  expect(check({ "sec-fetch-site": "same-origin" })).toBe(true);
  expect(check({ "sec-fetch-site": "cross-site", referer: "https://admin.example.com/" })).toBe(false);
  expect(check({ origin: "null", referer: "https://admin.example.com/" })).toBe(false);
});

test("Referer must match the public scheme even on plain HTTP hosts", () => {
  const request = new Request("http://admin.example.com/api", {
    method: "POST", headers: { host: "admin.example.com", referer: "https://admin.example.com/orders" },
  });
  expect(isSameOriginRequest(request)).toBe(false);
});
