import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET as callback } from "../../src/app/api/auth/console/callback/route.ts";
import { GET as start } from "../../src/app/api/auth/console/start/route.ts";
import { POST as staffLogin } from "../../src/app/api/auth/sign-in/route.ts";
import { consoleLoginSettings, consoleSwitcherUrl } from "../../src/lib/console-login.ts";
import { ConsoleOidcConfigError } from "../../src/lib/console-oidc.ts";
import { CONSOLE_TX_COOKIE, SESSION_COOKIE_NAME, unsealConsoleTransaction, unsealSession } from "../../src/lib/session.ts";
import { storeSwitcherAction } from "../../src/lib/shell-state.ts";

const issuer = "https://issuer.example.test";
const admin = "https://admin.example.test";
const engine = "https://engine.example.test";
const path = "/api/auth/console";
const redirectUri = admin + path + "/callback";
const clientId = "test-client";
const clientSecret = randomBytes(32).toString("hex");
const key = "cmk_" + randomBytes(32).toString("base64url");
const audience = "commerce";
const principal = { id: "person", name: "Sam", kind: "person", role: "staff", orgId: "shop", orgName: "Shop", currency: "EUR" };
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

function accessToken(overrides: Record<string, unknown> = {}) {
  const data = { iss: issuer, aud: audience, actor_kind: "person", sub: "user", org_id: "org", org_role: "admin",
    store_id: "store", store_role: "admin", exp: Math.floor(Date.now() / 1000) + 3600, ...overrides };
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = encode({ alg: "RS256", kid: "test" }) + "." + encode(data);
  return input + "." + sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
}

beforeEach(() => {
  vi.stubEnv("CONSOLE_OIDC_ENABLED", "true");
  vi.stubEnv("CONSOLE_OIDC_ISSUER", issuer);
  vi.stubEnv("CONSOLE_OIDC_AUDIENCE", audience);
  vi.stubEnv("CONSOLE_OIDC_JWKS_URL", "");
  vi.stubEnv("CONSOLE_OIDC_STORE_BINDINGS_JSON", JSON.stringify([{ orgId: "org", storeId: "store" }]));
  vi.stubEnv("CONSOLE_OIDC_CLIENT_ID", clientId);
  vi.stubEnv("CONSOLE_OIDC_CLIENT_SECRET", clientSecret);
  vi.stubEnv("CONSOLE_OIDC_REDIRECT_URI", redirectUri);
  vi.stubEnv("CONSOLE_SWITCHER_URL", issuer + "/stores");
  vi.stubEnv("COMMERCE_ENGINE_URL", engine);
  vi.stubEnv("ADMIN_COOKIE_INSECURE", "");
  vi.stubEnv("ADMIN_SESSION_SECRET", randomBytes(32).toString("hex"));
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("Unexpected HTTP request"); }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const begin = (returnTo?: string) => start(new Request(admin + path + "/start" + (returnTo === undefined ? "" : "?returnTo=" + encodeURIComponent(returnTo)), {
  headers: { "x-forwarded-host": "other.example.test" },
}));
const finish = (value: string, state: string) => callback(new NextRequest(redirectUri + "?code=abc&state=" + encodeURIComponent(state) + "&returnTo=//other.test", {
  headers: { cookie: CONSOLE_TX_COOKIE + "=" + value },
}));

async function transaction(returnTo?: string) {
  const response = await begin(returnTo);
  expect(response.status).toBe(302);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const cookie = response.cookies.get(CONSOLE_TX_COOKIE)!;
  expect([cookie.httpOnly, cookie.secure, cookie.path, cookie.sameSite, cookie.maxAge]).toEqual([true, true, path, "lax", 600]);
  const url = new URL(response.headers.get("location")!);
  const state = url.searchParams.get("state")!;
  const tx = unsealConsoleTransaction(cookie.value)!;
  expect(state === tx.state && /^[a-zA-Z0-9_-]{43}$/.test(state)).toBe(true);
  expect(unsealSession(cookie.value) === null).toBe(true);
  expect(url.origin + url.pathname).toBe(issuer + "/api/auth/oauth2/authorize");
  const challenge = createHash("sha256").update(tx.verifier).digest("base64url");
  expect(JSON.stringify(Object.fromEntries(url.searchParams)) === JSON.stringify({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: "openid profile email",
    resource: audience, code_challenge: challenge, code_challenge_method: "S256", state,
  })).toBe(true);
  expect(!url.href.includes(tx.verifier) && !url.href.includes(clientSecret)).toBe(true);
  return { value: cookie.value, state, tx };
}

function mockExchange(verifier: string, token: string, engineStatus = 200, exchangePrincipal: unknown = principal) {
  const keyExpiresAt = new Date(Date.now() + 120_000).toISOString();
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get("authorization");
    if (init.redirect !== "error") throw new Error("Unexpected redirect policy");
    if (url === issuer + "/api/auth/oauth2/token") {
      const body = init.body as URLSearchParams;
      if (init.method !== "POST" || auth !== "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64") ||
          body.get("code_verifier") !== verifier || body.get("grant_type") !== "authorization_code" ||
          body.get("code") !== "abc" || body.get("redirect_uri") !== redirectUri || body.has("client_secret")) {
        throw new Error("Unexpected token request");
      }
      calls.push("token");
      return Response.json({ access_token: token, id_token: "ignored" });
    }
    if (url === issuer + "/.well-known/jwks.json") return Response.json({ keys: [{ kid: "test", ...publicKey.export({ format: "jwk" }) }] });
    if (url === engine + "/admin/v1/session/console-exchange" && init.method === "POST" && auth === "Bearer " + token) {
      calls.push("engine");
      return Response.json({ key, principal: exchangePrincipal, keyExpiresAt }, { status: engineStatus });
    }
    throw new Error("Unexpected request");
  });
  return { keyExpiresAt, calls };
}

it("uses a fresh state and verifier, redeems the code privately and seals the short-lived key", async () => {
  const first = await transaction();
  expect(first.tx.returnTo).toBe("/");
  const { state, value, tx } = await transaction("/orders?mine=1");
  expect(first.state !== state && first.tx.verifier !== tx.verifier).toBe(true);
  const token = accessToken();
  const { calls, keyExpiresAt } = mockExchange(tx.verifier, token);
  const response = await finish(value, state);
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/orders?mine=1");
  expect(response.cookies.get(CONSOLE_TX_COOKIE)?.maxAge).toBe(0);
  expect(calls).toEqual(["token", "engine"]);
  const cookie = response.cookies.get(SESSION_COOKIE_NAME)!;
  expect(cookie.httpOnly).toBe(true);
  expect(cookie.maxAge).toBeLessThanOrEqual(120);
  const data = unsealSession(cookie.value)!;
  expect(data.key === key && Boolean(data.sid)).toBe(true);
  expect(data.principal).toEqual({ ...principal, via: "console" });
  expect(data.exp).toBe(Date.parse(keyExpiresAt));
  const publicResponse = JSON.stringify([...response.headers]) + await response.text();
  expect([key, token, clientSecret, tx.verifier].some(value => publicResponse.includes(value))).toBe(false);
});

it.each(["//other.test", "https://other.test", "/\\other.test", "/%2Fother.test", "/a/..//other.test", "/\n/other.test", "orders"])("refuses unsafe return path %j", async raw => {
  const response = await begin(raw);
  expect(response.status).toBe(400);
  expect(response.cookies.has(CONSOLE_TX_COOKIE)).toBe(false);
});

it("clears the transaction on missing, tampered, expired and mismatched callbacks before any exchange", async () => {
  vi.useFakeTimers();
  const { state, value } = await transaction();
  for (const [cookie, supplied] of [["", state], [value + "x", state], [value, ""], [value, "A".repeat(43)]] as const) {
    const result = await finish(cookie, supplied);
    expect(result.status).toBe(400);
    expect(result.cookies.get(CONSOLE_TX_COOKIE)?.maxAge).toBe(0);
    expect(result.cookies.has(SESSION_COOKIE_NAME)).toBe(false);
  }
  vi.advanceTimersByTime(600_000);
  expect((await finish(value, state)).status).toBe(400);
  expect(vi.mocked(fetch).mock.calls.length).toBe(0);
});

it("points only to the configured issuer for store selection", async () => {
  const { tx, value, state } = await transaction();
  const { calls } = mockExchange(tx.verifier, accessToken({ store_id: undefined }));
  const result = await finish(value, state);
  expect(result.status).toBe(403);
  expect(result.cookies.has(SESSION_COOKIE_NAME)).toBe(false);
  expect(await result.text()).toContain(issuer + "/stores?app=commerce-admin");
  expect(calls).toEqual(["token"]);
});

it("refuses an ID token locally and never seals a refused exchange", async () => {
  for (const idToken of [true, false]) {
    const { tx, value, state } = await transaction();
    const { calls } = mockExchange(tx.verifier, accessToken(idToken ? { nonce: "test" } : {}), 403);
    const response = await finish(value, state);
    expect(response.status).toBe(idToken ? 401 : 403);
    expect(response.cookies.get(CONSOLE_TX_COOKIE)?.maxAge).toBe(0);
    expect(response.cookies.has(SESSION_COOKIE_NAME)).toBe(false);
    expect(calls).toEqual(idToken ? ["token"] : ["token", "engine"]);
  }
});

it.each([
  { ...principal, id: 42 }, { ...principal, id: "" }, { ...principal, id: ["person"] },
  { ...principal, orgId: 7 }, { ...principal, orgId: "" }, { ...principal, orgId: { id: "shop" } },
])("refuses a malformed 200 exchange principal %j with 503 and no session", async malformed => {
  const { tx, value, state } = await transaction();
  const { calls } = mockExchange(tx.verifier, accessToken(), 200, malformed);
  const response = await finish(value, state);
  expect(calls).toEqual(["token", "engine"]);
  expect(response.status).toBe(503);
  expect(response.cookies.get(CONSOLE_TX_COOKIE)?.maxAge).toBe(0);
  expect(response.cookies.has(SESSION_COOKIE_NAME)).toBe(false);
});

it("ignores org_id and store_id hints on a Console launch and returns to /", async () => {
  const response = await start(new Request(admin + path + "/start?org_id=org_1&store_id=store_1"));
  expect(response.status).toBe(302);
  const url = new URL(response.headers.get("location")!);
  expect(url.origin + url.pathname).toBe(issuer + "/api/auth/oauth2/authorize");
  expect(url.searchParams.has("org_id") || url.searchParams.has("store_id")).toBe(false);
  expect(unsealConsoleTransaction(response.cookies.get(CONSOLE_TX_COOKIE)!.value)!.returnTo).toBe("/");
});

it.each([undefined, "", " "])("leaves the store binding to the engine when the Admin allowlist is %j", async raw => {
  vi.stubEnv("CONSOLE_OIDC_STORE_BINDINGS_JSON", raw);
  expect(consoleLoginSettings()?.config.bindings).toBeNull();
  for (const engineStatus of [200, 403]) {
    const { tx, value, state } = await transaction();
    const { calls } = mockExchange(tx.verifier, accessToken({ org_id: "org_new", store_id: "store_new" }), engineStatus);
    const response = await finish(value, state);
    expect(calls).toEqual(["token", "engine"]);
    expect(response.status).toBe(engineStatus === 200 ? 303 : 403);
    expect(response.cookies.has(SESSION_COOKIE_NAME)).toBe(engineStatus === 200);
  }
  for (const claims of [{ store_id: undefined }, { org_role: "member" }, { actor_kind: "agent" }, { aud: "other" }, { exp: Math.floor(Date.now() / 1000) - 600 }]) {
    const { tx, value, state } = await transaction();
    const { calls } = mockExchange(tx.verifier, accessToken(claims));
    const response = await finish(value, state);
    expect([401, 403]).toContain(response.status);
    expect(response.cookies.has(SESSION_COOKIE_NAME)).toBe(false);
    expect(calls).toEqual(["token"]);
  }
});

it("refuses a pair outside a configured Admin allowlist before contacting the engine", async () => {
  const { tx, value, state } = await transaction();
  const { calls } = mockExchange(tx.verifier, accessToken({ store_id: "store_new" }));
  const response = await finish(value, state);
  expect(response.status).toBe(403);
  expect(response.cookies.has(SESSION_COOKIE_NAME)).toBe(false);
  expect(calls).toEqual(["token"]);
});

it.each(["[]", "not json", '[{"orgId":"org"}]'])("fails closed when the Admin allowlist is set to %j", async raw => {
  const { tx, value, state } = await transaction();
  vi.stubEnv("CONSOLE_OIDC_STORE_BINDINGS_JSON", raw);
  expect(() => consoleLoginSettings()).toThrow(ConsoleOidcConfigError);
  expect((await begin()).status).toBe(503);
  const { calls } = mockExchange(tx.verifier, accessToken());
  const response = await finish(value, state);
  expect(response.status).toBe(503);
  expect(response.cookies.has(SESSION_COOKIE_NAME)).toBe(false);
  expect(calls).toEqual([]);
});

it("starts only with a trusted callback URL and complete client credentials", async () => {
  vi.stubEnv("CONSOLE_OIDC_REDIRECT_URI", admin + "/other");
  expect(() => consoleLoginSettings()).toThrow();
  vi.stubEnv("CONSOLE_OIDC_REDIRECT_URI", redirectUri);
  vi.stubEnv("ADMIN_SESSION_SECRET", "");
  expect((await begin()).status).toBe(503);
  vi.stubEnv("ADMIN_SESSION_SECRET", randomBytes(32).toString("hex"));
  vi.stubEnv("CONSOLE_OIDC_CLIENT_SECRET", "");
  expect((await begin()).status).toBe(503);
});

it("uses the Console switcher only for Console sessions with an enabled, validated URL", () => {
  expect(storeSwitcherAction("staff", "console", consoleSwitcherUrl())).toEqual({ label: "Switch store in Console", href: issuer + "/stores" });
  expect(storeSwitcherAction("owner", undefined, consoleSwitcherUrl())).toEqual({ label: "Organization & stores", href: "/settings/organization" });
  expect(storeSwitcherAction("staff", "console", undefined)).toEqual({ label: "Switch store key", href: "/sign-in" });
  for (const raw of ["http://other.test", "//other.test", "https://example.test/a/../b", issuer + "?hint=1", issuer + "#fragment"]) {
    vi.stubEnv("CONSOLE_SWITCHER_URL", raw);
    expect(() => consoleSwitcherUrl()).toThrow();
  }
  vi.stubEnv("CONSOLE_SWITCHER_URL", "http://localhost:3000/stores");
  expect(consoleSwitcherUrl()).toBe("http://localhost:3000/stores");
  vi.stubEnv("NODE_ENV", "production");
  expect(() => consoleSwitcherUrl()).toThrow();
});

it.each(["false", "TRUE", undefined])("keeps standalone sign-in unchanged while dark (%s)", async flag => {
  vi.stubEnv("CONSOLE_OIDC_ENABLED", flag);
  vi.stubEnv("CONSOLE_OIDC_ISSUER", "");
  vi.stubEnv("CONSOLE_SWITCHER_URL", "bad");
  expect(consoleSwitcherUrl()).toBeUndefined();
  expect(storeSwitcherAction("staff", "console", issuer)).toEqual({ label: "Switch store key", href: "/sign-in" });
  expect((await begin()).status).toBe(404);
  expect((await finish("", "")).status).toBe(404);
  expect(vi.mocked(fetch).mock.calls.length).toBe(0);
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    if (url.href !== engine + "/admin/v1/me" || new Headers(init.headers).get("authorization") !== "Bearer " + key) throw new Error("Unexpected request");
    return Response.json({ ...principal, org: { name: principal.orgName, currency: principal.currency } });
  });
  const result = await staffLogin(new Request(admin + "/api/auth/sign-in", {
    method: "POST", headers: { origin: admin, "content-type": "application/json" }, body: JSON.stringify({ key }),
  }));
  expect(result.status).toBe(200);
  const data = unsealSession(result.cookies.get(SESSION_COOKIE_NAME)!.value)!;
  expect(data.key === key && !("via" in data.principal)).toBe(true);
  expect(storeSwitcherAction(data.principal.role, data.principal.via, issuer)).toEqual({ label: "Switch store key", href: "/sign-in" });
});
