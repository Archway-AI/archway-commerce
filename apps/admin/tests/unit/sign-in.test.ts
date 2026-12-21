import { expect, test, vi } from "vitest";
import { POST } from "../../src/app/api/auth/sign-in/route.ts";
import { verifyStaffKey } from "../../src/lib/engine.ts";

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

test("behind a trusted proxy, an address with 5 refused keys in 10 minutes is answered 429 before the engine is asked; another address is not", async () => {
  vi.stubEnv("VERCEL", "1");
  try {
    vi.mocked(verifyStaffKey).mockClear();
    const from = (ip: string) => POST(new Request("https://admin.example.test/api/auth/sign-in", {
      method: "POST", headers: { origin: "https://admin.example.test", "content-type": "application/json", "x-forwarded-for": `${ip}, 10.0.0.1` }, body: '{"key":"guess"}',
    }));
    for (let i = 0; i < 5; i++) expect((await from("203.0.113.9")).status).toBe(401);
    const limited = await from("203.0.113.9");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await limited.json()).toEqual({ error: "Too many sign-in attempts failed. Wait a few minutes and try again." });
    expect(verifyStaffKey).toHaveBeenCalledTimes(5);
    expect((await from("198.51.100.20")).status).toBe(401);
  } finally {
    vi.unstubAllEnvs();
  }
});

test("without a trusted proxy the forwarded address is not believed, so nobody can be locked out by naming them", async () => {
  vi.stubEnv("VERCEL", "");
  vi.stubEnv("TRUST_PROXY", "");
  try {
    const spoofed = () => POST(new Request("https://admin.example.test/api/auth/sign-in", {
      method: "POST", headers: { origin: "https://admin.example.test", "content-type": "application/json", "x-forwarded-for": "192.0.2.50" }, body: '{"key":"guess"}',
    }));
    for (let i = 0; i < 8; i++) expect((await spoofed()).status).toBe(401);
  } finally {
    vi.unstubAllEnvs();
  }
});
