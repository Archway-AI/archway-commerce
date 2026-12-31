// The admin's session cookie ends no later than the staff key it holds: GET /me reports the key's expiry.
import { expect, test, vi } from "vitest";
import { POST } from "../../src/app/api/auth/sign-in/route.ts";
import { verifyStaffKey } from "../../src/lib/engine.ts";
import { SESSION_COOKIE_NAME, SESSION_TTL_SECONDS, unsealSession, type Principal } from "../../src/lib/session.ts";

const PRINCIPAL: Principal = { id: "k1", name: "Sam", kind: "person", role: "staff", orgId: "o1", orgName: "Shop", currency: "CAD" };

vi.mock("../../src/lib/engine.ts", () => ({ verifyStaffKey: vi.fn() }));

const signIn = async () => {
  const res = await POST(new Request("https://admin.example.test/api/auth/sign-in", {
    method: "POST", headers: { origin: "https://admin.example.test", "content-type": "application/json" }, body: '{"key":"cmk_test"}',
  }));
  expect(res.status).toBe(200);
  expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE_NAME}=`))!;
  return { value: decodeURIComponent(cookie.split(";")[0]!.split("=").slice(1).join("=")), maxAge: Number(/Max-Age=(\d+)/i.exec(cookie)?.[1]) };
};

test("a session from a key that expires in an hour ends when the key does", async () => {
  const now = Date.now();
  vi.mocked(verifyStaffKey).mockResolvedValueOnce({ ok: true, principal: PRINCIPAL, keyExpiresAt: new Date(now + 3_600_000).toISOString() } as never);
  const { value, maxAge } = await signIn();
  expect(maxAge).toBeLessThanOrEqual(3600);
  expect(unsealSession(value, now + 30 * 60_000)).not.toBeNull();
  expect(unsealSession(value, now + 2 * 3_600_000)).toBeNull();
});

test("a session from a key with no expiry still lasts 12 hours", async () => {
  vi.mocked(verifyStaffKey).mockResolvedValueOnce({ ok: true, principal: PRINCIPAL, keyExpiresAt: null } as never);
  const { value, maxAge } = await signIn();
  expect(maxAge).toBe(SESSION_TTL_SECONDS);
  expect(unsealSession(value, Date.now() + 11 * 3_600_000)).not.toBeNull();
});
