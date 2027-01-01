// Sign-out ends the session on the server: a copy of the cookie is refused afterwards, checked against the engine's record of signed-out
// sessions. The engine here is a fake that keeps the signed-out session ids in a Set, as the real one keeps them in a table.
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { POST as signOut } from "../../src/app/api/auth/sign-out/route.ts";
import { SessionCheckUnavailable, getServerSession, requireServerSession, routeSession } from "../../src/lib/principal.ts";
import { getShopTimezone } from "../../src/lib/shop-timezone.ts";
import { SESSION_COOKIE_NAME, SESSION_TTL_SECONDS, sealSession, type Principal } from "../../src/lib/session.ts";

const redirectMock = vi.hoisted(() =>
  vi.fn((url: string): never => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  }),
);
vi.mock("next/navigation", () => ({ redirect: redirectMock }));

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
}));

const SECRET = "session-revocation-test-secret";
const ENGINE = "http://engine.test";
const ADMIN = "https://admin.example.test";
const PRINCIPAL: Principal = {
  id: "01950000-0000-7000-8000-000000000001",
  name: "Olive Owner",
  kind: "person",
  role: "owner",
  orgId: "01950000-0000-7000-8000-000000000099",
  orgName: "Archway Goods",
  currency: "USD",
};
const KEY = "cmk_test_session_revocation_key";

// The fake engine: GET /session answers 204 or 401, POST /session/sign-out records the session id. `down` makes every call fail as a network error.
const engine = { timezone: "", revoked: new Set<string>(), down: false, calls: [] as string[] };
const fakeFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  const method = init?.method ?? "GET";
  engine.calls.push(`${method} ${url.pathname}`);
  if (engine.down) throw new TypeError("fetch failed");
  const headers = new Headers(init?.headers);
  if (headers.get("authorization") !== `Bearer ${KEY}`) return new Response(null, { status: 401 });
  const sid = headers.get("x-archway-admin-session");
  if (sid !== null && engine.revoked.has(sid)) return Response.json({ error: "session_signed_out" }, { status: 401 });
  const base = `/admin/v1/orgs/${PRINCIPAL.orgId}`;
  if (url.pathname === `${base}/session` && method === "GET") {
    return new Response(null, {
      status: sid ? 204 : 400,
      headers: engine.timezone ? { "X-Archway-Shop-Timezone": engine.timezone } : {},
    });
  }
  if (url.pathname === `${base}/session/sign-out` && method === "POST") {
    if (!sid) return new Response(null, { status: 400 });
    engine.revoked.add(sid);
    return new Response(null, { status: 204 });
  }
  return new Response(null, { status: 404 });
});

/** A cookie sealed the way the Admin sealed them before session ids: the same cipher, no sid in the payload (unless `extra` adds one). */
function sealLegacy(extra: Record<string, unknown> = {}, nowMs = Date.now()): string {
  const payload = { key: KEY, principal: PRINCIPAL, exp: nowMs + SESSION_TTL_SECONDS * 1000, ...extra };
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(SECRET, "utf8").digest(), iv);
  const data = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(payload), "utf8")), cipher.final()]);
  return `${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${data.toString("base64url")}`;
}

const useCookie = (token: string) => jar.set(SESSION_COOKIE_NAME, token);
const signOutRequest = (token: string, origin = ADMIN) =>
  signOut(new NextRequest(`${ADMIN}/api/auth/sign-out`, { method: "POST", headers: { origin, cookie: `${SESSION_COOKIE_NAME}=${token}` } }));
const clearsCookie = (res: Response) => /archway_admin_session=;/.test(res.headers.get("set-cookie") ?? "");

beforeEach(() => {
  vi.stubEnv("ADMIN_SESSION_SECRET", SECRET);
  vi.stubEnv("COMMERCE_ENGINE_URL", ENGINE);
  vi.stubGlobal("fetch", fakeFetch);
  engine.revoked.clear();
  engine.timezone = "";
  engine.down = false;
  engine.calls = [];
  jar.clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test.each([
  ["Asia/Tokyo", "America/Chicago", "Asia/Tokyo"],
  ["", "America/Chicago", "America/Chicago"],
  ["   ", "America/Chicago", "America/Chicago"],
  ["", undefined, "UTC"],
] as const)("session timezone %j with cookie %j gives %s without a shop request", async (header, timezone, expected) => {
  useCookie(sealSession({ key: KEY, principal: { ...PRINCIPAL, timezone } }));
  engine.timezone = header;
  const session = await requireServerSession();
  expect(session.principal.timezone).toBe(header.trim() || timezone);
  expect(await getShopTimezone(session)).toBe(expected);
  expect(engine.calls).toEqual([`GET /admin/v1/orgs/${PRINCIPAL.orgId}/session`]);
});

test("a cookie used again after sign-out is refused, while another cookie of the same key stays valid", async () => {
  const copied = sealSession({ key: KEY, principal: PRINCIPAL });
  const other = sealSession({ key: KEY, principal: PRINCIPAL });

  useCookie(copied);
  expect((await getServerSession())?.principal.id).toBe(PRINCIPAL.id);

  const res = await signOutRequest(copied);
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe("/sign-in?signed_out=1");
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(clearsCookie(res)).toBe(true);
  expect(engine.revoked.size).toBe(1);

  useCookie(copied);
  expect(await getServerSession()).toBeNull();
  const refused = await routeSession();
  expect(refused).toBeInstanceOf(Response);
  expect((refused as Response).status).toBe(401);

  useCookie(other);
  expect((await getServerSession())?.principal.id).toBe(PRINCIPAL.id);
});

test("when the engine cannot be asked, the session is not trusted: getServerSession throws and a route answers 503 with the reason", async () => {
  useCookie(sealSession({ key: KEY, principal: PRINCIPAL }));
  engine.down = true;
  await expect(getServerSession()).rejects.toBeInstanceOf(SessionCheckUnavailable);
  const res = await routeSession();
  expect(res).toBeInstanceOf(Response);
  expect((res as Response).status).toBe(503);
  expect(await (res as Response).json()).toEqual({ error: new SessionCheckUnavailable().message });
  expect(new SessionCheckUnavailable().message).toBe("Could not confirm that this Admin session is still signed in: the commerce engine did not answer. Try again in a moment.");
});

test("sign-out from another origin is refused and the engine is not called", async () => {
  const token = sealSession({ key: KEY, principal: PRINCIPAL });
  const res = await signOutRequest(token, "https://evil.example.test");
  expect(res.status).toBe(403);
  expect(engine.calls).toEqual([]);
  expect(engine.revoked.size).toBe(0);
});

test("a cookie sealed before session ids still works, and sign-out ends it and every copy of it", async () => {
  const legacy = sealLegacy();
  useCookie(legacy);
  expect((await getServerSession())?.principal.id).toBe(PRINCIPAL.id);

  expect((await signOutRequest(legacy)).status).toBe(303);
  expect(engine.revoked.size).toBe(1);
  expect([...engine.revoked][0]).toMatch(/^legacy-[A-Za-z0-9_-]{43}$/);

  useCookie(legacy);
  expect(await getServerSession()).toBeNull();
});

/** Copies of a cookie anyone can make without the secret, which a lenient base64url decoder reads as the same bytes. */
function alteredCopies(token: string): string[] {
  const [iv, tag, data] = token.split(".") as [string, string, string];
  const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  // The 22nd character of a 16-byte tag carries 2 bits of it; its 4 low bits are unused.
  const lowBitFlipped = tag.slice(0, -1) + B64URL[B64URL.indexOf(tag.at(-1)!) ^ 1];
  return [`${iv}.${lowBitFlipped}.${data}`, `${iv}.${tag}==.${data}`, `${iv}+.${tag}.${data}`, `${iv}.${tag}.${data}=`];
}

test("a signed-out cookie altered without the secret is still refused, sealed before session ids or after", async () => {
  for (const token of [sealLegacy(), sealSession({ key: KEY, principal: PRINCIPAL })]) {
    expect((await signOutRequest(token)).status).toBe(303);
    for (const copy of alteredCopies(token)) {
      jar.set(SESSION_COOKIE_NAME, copy);
      expect(await getServerSession(), copy).toBeNull();
    }
  }
});

test("a cookie whose session id is malformed is no session, and the engine is not asked", async () => {
  useCookie(sealLegacy({ sid: "short" }));
  expect(await getServerSession()).toBeNull();
  expect(engine.calls).toEqual([]);
});

test("sign-out with the engine down still clears the cookie and says the sign-out was not recorded", async () => {
  const token = sealSession({ key: KEY, principal: PRINCIPAL });
  engine.down = true;
  const res = await signOutRequest(token);
  expect(res.status).toBe(303);
  expect(res.headers.get("location")).toBe("/sign-in?signout=incomplete");
  expect(clearsCookie(res)).toBe(true);
});

test("requireServerSession auto-starts Console OIDC when enabled, else redirects to /sign-in", async () => {
  redirectMock.mockClear();
  vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
  await expect(requireServerSession()).rejects.toThrow("NEXT_REDIRECT:/sign-in");

  redirectMock.mockClear();
  vi.stubEnv("CONSOLE_OIDC_ENABLED", "true");
  vi.stubEnv("CONSOLE_OIDC_ISSUER", "https://console.example.test");
  vi.stubEnv("CONSOLE_OIDC_AUDIENCE", "commerce");
  vi.stubEnv("CONSOLE_OIDC_CLIENT_ID", "client-1");
  vi.stubEnv("CONSOLE_OIDC_REDIRECT_URI", `${ADMIN}/api/auth/console/callback`);
  await expect(requireServerSession()).rejects.toThrow("NEXT_REDIRECT:/api/auth/console/start");

  // Misconfigured Console OIDC falls back cleanly to /sign-in instead of throwing.
  redirectMock.mockClear();
  vi.stubEnv("CONSOLE_OIDC_ISSUER", "not-a-url");
  await expect(requireServerSession()).rejects.toThrow("NEXT_REDIRECT:/sign-in");
});
