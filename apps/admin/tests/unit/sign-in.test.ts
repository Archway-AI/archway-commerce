import { describe, expect, test, vi } from "vitest";
import { POST } from "../../src/app/api/auth/sign-in/route.ts";
import { verifyStaffKey } from "../../src/lib/engine.ts";
import { signInClient, SIGN_IN_WINDOW_MS, trustedProxyHops } from "../../src/lib/sign-in-limit.ts";

vi.mock("../../src/lib/engine.ts", () => ({
  verifyStaffKey: vi.fn(async () => ({ ok: false, error: "Invalid fixture", status: 401 })),
}));

const post = (origin: string, type: string) => POST(new Request("https://admin.example.test/api/auth/sign-in", {
  method: "POST", headers: { origin, "content-type": type }, body: '{"key":"test-key"}',
}));

test("sign-in checks the origin and JSON media type before verifying input", async () => {
  expect((await post("https://other.example.test", "application/json")).status).toBe(403);
  expect((await post("https://admin.example.test", "text/plain")).status).toBe(415);
  expect(verifyStaffKey).not.toHaveBeenCalled();
  expect((await post("https://admin.example.test", "application/json; charset=utf-8")).status).toBe(401);
  expect(verifyStaffKey).toHaveBeenCalledOnce();
});

test("behind a trusted proxy, an address with 5 refused keys in 10 minutes is answered 429 before the engine is asked; spoofing leftmost X-Forwarded-For does not bypass the limit", async () => {
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("TRUST_PROXY_HOPS", "");
  try {
    vi.mocked(verifyStaffKey).mockClear();
    const from = (spoofed: string, realClient: string) => POST(new Request("https://admin.example.test/api/auth/sign-in", {
      method: "POST",
      headers: {
        origin: "https://admin.example.test",
        "content-type": "application/json",
        "x-forwarded-for": `${spoofed}, ${realClient}`,
      },
      body: '{"key":"guess"}',
    }));
    // Attacker rotates the spoofed leftmost IP on every request, while the trusted edge appends the real client IP on the right.
    for (let i = 0; i < 5; i++) expect((await from(`198.51.100.${i + 1}`, "203.0.113.9")).status).toBe(401);
    const limited = await from("198.51.100.99", "203.0.113.9");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await limited.json()).toEqual({ error: "Too many sign-in attempts failed. Wait a few minutes and try again." });
    expect(verifyStaffKey).toHaveBeenCalledTimes(5);
    // A genuinely different client IP on the right is unaffected.
    expect((await from("198.51.100.99", "198.51.100.20")).status).toBe(401);
  } finally {
    vi.unstubAllEnvs();
  }
});

test("direct deployments share a larger failure budget regardless of forwarded addresses", async () => {
  vi.stubEnv("VERCEL", "");
  vi.stubEnv("TRUST_PROXY", "");
  try {
    vi.useFakeTimers();
    vi.advanceTimersByTime(SIGN_IN_WINDOW_MS);
    vi.mocked(verifyStaffKey).mockClear();
    const spoofed = (i: number) => POST(new Request("https://admin.example.test/api/auth/sign-in", {
      method: "POST", headers: { origin: "https://admin.example.test", "content-type": "application/json", "x-forwarded-for": `192.0.2.${i}` }, body: '{"key":"guess"}',
    }));
    for (let i = 1; i <= 30; i++) expect((await spoofed(i)).status).toBe(401);
    const blocked = await spoofed(31);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Cache-Control")).toBe("private, no-store");
    expect(blocked.headers.get("Retry-After")).toBe("600");
    expect(verifyStaffKey).toHaveBeenCalledTimes(30);
    vi.advanceTimersByTime(SIGN_IN_WINDOW_MS);
    expect((await spoofed(32)).status).toBe(401);
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  }
});

describe("signInClient and TRUST_PROXY_HOPS", () => {
  const reqWith = (headers: Record<string, string>) =>
    new Request("https://admin.example.test/api/auth/sign-in", { method: "POST", headers });

  test("defaults TRUST_PROXY_HOPS to 1 and ignores invalid, zero, or negative values", () => {
    expect(trustedProxyHops({})).toBe(1);
    expect(trustedProxyHops({ TRUST_PROXY_HOPS: "" })).toBe(1);
    expect(trustedProxyHops({ TRUST_PROXY_HOPS: "0" })).toBe(1);
    expect(trustedProxyHops({ TRUST_PROXY_HOPS: "-2" })).toBe(1);
    expect(trustedProxyHops({ TRUST_PROXY_HOPS: "1.5" })).toBe(1);
    expect(trustedProxyHops({ TRUST_PROXY_HOPS: "two" })).toBe(1);
    expect(trustedProxyHops({ TRUST_PROXY_HOPS: "17" })).toBe(1);
    expect(trustedProxyHops({ TRUST_PROXY_HOPS: "2" })).toBe(2);
    expect(trustedProxyHops({ TRUST_PROXY_HOPS: " 16 " })).toBe(16);
  });

  test("selects right-to-left by TRUST_PROXY_HOPS so spoofed leftmost entries are ignored", () => {
    const chain = reqWith({ "x-forwarded-for": "1.1.1.1, 203.0.113.42, 10.0.0.5" });
    expect(signInClient(chain, { TRUST_PROXY: "true" })).toBe("10.0.0.5");
    expect(signInClient(chain, { TRUST_PROXY: "true", TRUST_PROXY_HOPS: "2" })).toBe("203.0.113.42");
    expect(signInClient(chain, { TRUST_PROXY: "true", TRUST_PROXY_HOPS: "3" })).toBe("1.1.1.1");
    // Clamps to index 0 when TRUST_PROXY_HOPS exceeds the chain length.
    expect(signInClient(chain, { TRUST_PROXY: "true", TRUST_PROXY_HOPS: "9" })).toBe("1.1.1.1");
  });

  test("skips blank comma-separated segments in X-Forwarded-For", () => {
    const req = reqWith({ "x-forwarded-for": " 198.51.100.1 , , 203.0.113.7 , " });
    expect(signInClient(req, { TRUST_PROXY: "true" })).toBe("203.0.113.7");
    expect(signInClient(req, { TRUST_PROXY: "true", TRUST_PROXY_HOPS: "2" })).toBe("198.51.100.1");
    expect(signInClient(reqWith({ "x-forwarded-for": " , , " }), { TRUST_PROXY: "true" })).toBeUndefined();
  });

  test("with explicit TRUST_PROXY=true, ignores attacker-supplied X-Real-IP when X-Forwarded-For is present and falls back to X-Real-IP only when absent", () => {
    const req = reqWith({
      "x-real-ip": " 198.51.100.77 ",
      "x-forwarded-for": "1.1.1.1, 203.0.113.42, 10.0.0.5",
    });
    expect(signInClient(req, { TRUST_PROXY: "true" })).toBe("10.0.0.5");
    expect(signInClient(req, { TRUST_PROXY: "true", TRUST_PROXY_HOPS: "2" })).toBe("203.0.113.42");
    expect(signInClient(req, { TRUST_PROXY: "1", TRUST_PROXY_HOPS: "2" })).toBe("203.0.113.42");
    expect(signInClient(reqWith({ "x-forwarded-for": " , , ", "x-real-ip": "198.51.100.77" }), { TRUST_PROXY: "true" })).toBeUndefined();
    expect(signInClient(reqWith({ "x-real-ip": " 198.51.100.77 " }), { TRUST_PROXY: "true" })).toBe("198.51.100.77");
  });

  test("in Vercel mode (TRUST_PROXY unset, VERCEL set), prefers X-Real-IP and falls back to right-to-left X-Forwarded-For", () => {
    const req = reqWith({
      "x-real-ip": " 198.51.100.77 ",
      "x-forwarded-for": "1.1.1.1, 203.0.113.42, 10.0.0.5",
    });
    expect(signInClient(req, { VERCEL: "1" })).toBe("198.51.100.77");
    expect(signInClient(req, { VERCEL: "1", TRUST_PROXY_HOPS: "2" })).toBe("198.51.100.77");
    const noRealIp = reqWith({ "x-forwarded-for": "1.1.1.1, 203.0.113.42, 10.0.0.5" });
    expect(signInClient(noRealIp, { VERCEL: "1" })).toBe("10.0.0.5");
    expect(signInClient(noRealIp, { VERCEL: "1", TRUST_PROXY_HOPS: "2" })).toBe("203.0.113.42");
  });

  test("rotating spoofed X-Real-IP under TRUST_PROXY=true does not bypass the 5-failure rate limit", async () => {
    vi.stubEnv("TRUST_PROXY", "true");
    vi.stubEnv("TRUST_PROXY_HOPS", "1");
    vi.stubEnv("VERCEL", "");
    try {
      vi.mocked(verifyStaffKey).mockClear();
      const attempt = (spoofedRealIp: string) =>
        POST(new Request("https://admin.example.test/api/auth/sign-in", {
          method: "POST",
          headers: {
            origin: "https://admin.example.test",
            "content-type": "application/json",
            "x-real-ip": spoofedRealIp,
            "x-forwarded-for": "198.51.100.1, 203.0.113.88",
          },
          body: '{"key":"guess"}',
        }));
      for (let i = 0; i < 5; i += 1) {
        expect((await attempt(`192.0.2.${i + 1}`)).status).toBe(401);
      }
      const blocked = await attempt("192.0.2.250");
      expect(blocked.status).toBe(429);
      expect(verifyStaffKey).toHaveBeenCalledTimes(5);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

test("forwards engine 429 Retry-After with a clear user-facing error message and private no-store caching", async () => {
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv("TRUST_PROXY", "");
  try {
    vi.mocked(verifyStaffKey).mockReset();
    vi.mocked(verifyStaffKey)
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        error: "Too many sign-in attempts. Wait a moment and try again.",
        retryAfter: "42",
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        error: "too_many_requests",
        retryAfter: "15",
      });

    const call = (ip: string) => POST(new Request("https://admin.example.test/api/auth/sign-in", {
      method: "POST",
      headers: {
        origin: "https://admin.example.test",
        "content-type": "application/json",
        "x-real-ip": ip,
      },
      body: '{"key":"test-key"}',
    }));

    const first = await call("198.51.100.201");
    expect(first.status).toBe(429);
    expect(first.headers.get("Retry-After")).toBe("42");
    expect(first.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await first.json()).toEqual({ error: "Too many sign-in attempts. Wait a moment and try again." });

    const second = await call("198.51.100.202");
    expect(second.status).toBe(429);
    expect(second.headers.get("Retry-After")).toBe("15");
    expect(second.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await second.json()).toEqual({ error: "Too many sign-in attempts. Wait a moment and try again." });
  } finally {
    vi.mocked(verifyStaffKey).mockImplementation(async () => ({ ok: false, error: "Invalid fixture", status: 401 }));
    vi.unstubAllEnvs();
  }
});
