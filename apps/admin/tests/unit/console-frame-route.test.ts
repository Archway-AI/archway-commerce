import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as signOut } from "../../src/app/api/auth/sign-out/route.ts";
import { GET } from "../../src/app/api/console/frame/route.ts";
import { CONSOLE_TOKEN_COOKIE, SESSION_COOKIE_NAME, sealConsoleToken, sealSession, unsealSession, type Principal } from "../../src/lib/session.ts";

const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined) }),
}));

const ADMIN = "https://admin.example.test";
const CONSOLE = "https://console.example.test";
const ENGINE = "https://engine.example.test";
const TOKEN = "person-token";
const PERSON: Principal = { id: "person", name: "Sam", kind: "person", role: "owner", orgId: "shop", orgName: "Shop", currency: "EUR", via: "console" };
const STAFF: Principal = { ...PERSON };
delete STAFF.via;
const FRAME = {
  schema: "archway.console-frame.v1",
  org: { id: "org_1", name: "Fieldwork Group", role: "owner" },
  otherOrgs: [],
  apps: [],
  stores: [{ id: "store_1", name: "Fieldwork Goods", host: "archway" }],
  attention: { total: 0, byApp: {}, incomplete: [] },
  links: { home: "/", stores: "/stores", attention: "/", people: null, orgSettings: null, mySettings: "/account" },
};

/** What Console answers, the calls that reached it, and whether the engine still knows the session. */
let consoleAnswer: () => Response;
let consoleCalls: { url: string; headers: Headers }[];
let live: boolean;

beforeEach(() => {
  consoleAnswer = () => Response.json(FRAME);
  consoleCalls = [];
  live = true;
  vi.stubEnv("ADMIN_SESSION_SECRET", "console-frame-test-secret");
  vi.stubEnv("ADMIN_COOKIE_INSECURE", "");
  vi.stubEnv("COMMERCE_ENGINE_URL", ENGINE);
  vi.stubEnv("CONSOLE_OIDC_ENABLED", "true");
  vi.stubEnv("CONSOLE_OIDC_ISSUER", CONSOLE);
  vi.stubEnv("CONSOLE_OIDC_AUDIENCE", "commerce");
  vi.stubEnv("CONSOLE_OIDC_JWKS_URL", "");
  vi.stubEnv("CONSOLE_OIDC_STORE_BINDINGS_JSON", "");
  vi.stubEnv("CONSOLE_OIDC_CLIENT_ID", "commerce-admin");
  vi.stubEnv("CONSOLE_OIDC_CLIENT_SECRET", "");
  vi.stubEnv("CONSOLE_OIDC_REDIRECT_URI", `${ADMIN}/api/auth/console/callback`);
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === ENGINE) return new Response(null, { status: live ? 204 : 401 });
    consoleCalls.push({ url: url.href, headers: new Headers(init?.headers) });
    return consoleAnswer();
  }));
});
afterEach(() => {
  jar.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const newSession = (principal: Principal = PERSON) => sealSession({ key: "cmk_test", principal });
const ask = (session: string | undefined, token: string | undefined) => {
  if (session) jar.set(SESSION_COOKIE_NAME, session);
  return GET(new NextRequest(`${ADMIN}/api/console/frame`, { headers: token ? { cookie: `${CONSOLE_TOKEN_COOKIE}=${token}` } : {} }));
};

it("asks the configured Console as the signed-in person and keeps the answer out of caches", async () => {
  const session = newSession();
  const response = await ask(session, sealConsoleToken(TOKEN, unsealSession(session)!));
  expect(await response.json()).toEqual({ frame: FRAME, consoleUrl: CONSOLE });
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(consoleCalls).toHaveLength(1);
  expect(new URL(consoleCalls[0]!.url).origin).toBe(CONSOLE);
  expect(consoleCalls[0]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  expect(consoleCalls[0]!.headers.has("cookie")).toBe(false);
});

it.each([
  ["a session made with a staff key", () => { const s = newSession(STAFF); return [s, sealConsoleToken(TOKEN, unsealSession(s)!)]; }],
  ["the token of another session", () => [newSession(), sealConsoleToken(TOKEN, unsealSession(newSession())!)]],
  ["no token", () => [newSession(), undefined]],
  ["a changed token", () => { const s = newSession(); return [s, `${sealConsoleToken(TOKEN, unsealSession(s)!)}x`]; }],
] as const)("asks nobody for %s", async (_what, cookies) => {
  const [session, token] = cookies();
  const response = await ask(session, token);
  expect([response.status, await response.json()]).toEqual([200, { frame: null, consoleUrl: null }]);
  expect(consoleCalls).toEqual([]);
});

it("answers 401 to a person who is not signed in, or was signed out, and asks nobody", async () => {
  const session = newSession();
  const token = sealConsoleToken(TOKEN, unsealSession(session)!);
  const unauthed = await ask(undefined, token);
  expect(unauthed.status).toBe(401);
  expect(unauthed.headers.get("cache-control")).toBe("private, no-store");
  live = false;
  const ended = await ask(session, token);
  expect(ended.status).toBe(401);
  expect(ended.headers.get("cache-control")).toBe("private, no-store");
  expect(consoleCalls).toEqual([]);
});

it("has no answer when Console is off, fails, or sends something else", async () => {
  const session = newSession();
  const token = sealConsoleToken(TOKEN, unsealSession(session)!);
  for (const answer of [
    () => new Response(null, { status: 503 }),
    () => new Response("<p>Sign in</p>"),
    () => Response.json({ ...FRAME, schema: "other" }),
    () => { throw new TypeError("fetch failed"); },
  ]) {
    consoleAnswer = answer;
    expect(await (await ask(session, token)).json()).toEqual({ frame: null, consoleUrl: null });
  }
  const before = consoleCalls.length;
  for (const [name, value] of [["CONSOLE_OIDC_REDIRECT_URI", "not an address"], ["CONSOLE_OIDC_ENABLED", "false"]] as const) {
    vi.stubEnv(name, value);
    expect(await (await ask(session, token)).json()).toEqual({ frame: null, consoleUrl: null });
  }
  expect(consoleCalls).toHaveLength(before);
});

it("forgets the token when the person signs out", async () => {
  const response = await signOut(new NextRequest(`${ADMIN}/api/auth/sign-out`, {
    method: "POST", headers: { origin: ADMIN, host: "admin.example.test", cookie: `${SESSION_COOKIE_NAME}=${newSession()}` },
  }));
  const cleared = response.cookies.get(CONSOLE_TOKEN_COOKIE);
  expect([cleared?.value, cleared?.maxAge, cleared?.path]).toEqual(["", 0, "/api/console"]);
});
