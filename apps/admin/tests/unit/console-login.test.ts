import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as callback } from "../../src/app/api/auth/console/callback/route.ts";
import { GET as start } from "../../src/app/api/auth/console/start/route.ts";
import { POST as staffLogin } from "../../src/app/api/auth/sign-in/route.ts";
import { consoleLoginSettings, consoleSwitcherUrl } from "../../src/lib/console-login.ts";
import { proxy } from "../../src/proxy.ts";
import { CONSOLE_TOKEN_COOKIE, CONSOLE_TX_COOKIE, SESSION_COOKIE_NAME, sealSession, unsealConsoleToken, unsealConsoleTransaction, unsealSession } from "../../src/lib/session.ts";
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
    response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: "profile",
    resource: audience, code_challenge: challenge, code_challenge_method: "S256", state,
  })).toBe(true);
  expect(!url.href.includes(tx.verifier) && !url.href.includes(clientSecret)).toBe(true);
  return { value: cookie.value, state, tx };
}

function mockExchange(verifier: string, token: string, engineStatus = 200, secret: string | null = clientSecret) {
  const keyExpiresAt = new Date(Date.now() + 120_000).toISOString();
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const auth = new Headers(init.headers).get("authorization");
    if (init.redirect !== "error") throw new Error("Unexpected redirect policy");
    if (url === issuer + "/api/auth/oauth2/token") {
      const body = init.body as URLSearchParams;
      if (init.method !== "POST" || auth !== (secret ? "Basic " + Buffer.from(clientId + ":" + secret).toString("base64") : null) ||
          body.get("client_id") !== (secret ? null : clientId) ||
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
      return Response.json({ key, principal, keyExpiresAt }, { status: engineStatus });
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
  expect(data.principal).toEqual({ ...principal, via: "console", consoleStoreId: "store" });
  expect(data.exp).toBe(Date.parse(keyExpiresAt));
  const publicResponse = JSON.stringify([...response.headers]) + await response.text();
  expect([key, token, clientSecret, tx.verifier].some(value => publicResponse.includes(value))).toBe(false);
});

it("keeps Console's token for the menu's route only, sealed, and only for this session", async () => {
  const { state, value, tx } = await transaction();
  const token = accessToken();
  mockExchange(tx.verifier, token);
  const response = await finish(value, state);
  const session = response.cookies.get(SESSION_COOKIE_NAME)!;
  const kept = response.cookies.get(CONSOLE_TOKEN_COOKIE)!;
  expect([kept.httpOnly, kept.secure, kept.sameSite, kept.path, kept.maxAge]).toEqual([true, true, "lax", "/api/console", session.maxAge]);
  const mine = unsealSession(session.value)!;
  expect(unsealConsoleToken(kept.value, mine) === token).toBe(true);
  const next = unsealSession(sealSession({ key, principal: mine.principal }))!;
  expect(unsealConsoleToken(kept.value, next)).toBeNull();
  // Neither cookie can stand in for the other.
  expect(unsealSession(kept.value)).toBeNull();
  expect(unsealConsoleToken(session.value, mine)).toBeNull();
});

it("signs in without the menu's token and clears any earlier one when a browser would drop it", async () => {
  const { state, value, tx } = await transaction();
  mockExchange(tx.verifier, accessToken({ padding: "x".repeat(3000) }));
  const response = await finish(value, state);
  expect(response.status).toBe(303);
  expect(response.cookies.has(SESSION_COOKIE_NAME)).toBe(true);
  const cleared = response.cookies.get(CONSOLE_TOKEN_COOKIE);
  expect([cleared?.value, cleared?.maxAge, cleared?.path]).toEqual(["", 0, "/api/console"]);
});

it("names itself without a secret when Console gave it none", async () => {
  vi.stubEnv("CONSOLE_OIDC_CLIENT_SECRET", "");
  const { state, value, tx } = await transaction();
  const { calls } = mockExchange(tx.verifier, accessToken(), 200, null);
  expect((await finish(value, state)).status).toBe(303);
  expect(calls).toEqual(["token", "engine"]);
});

it.each(["//other.test", "https://other.test", "/\\other.test", "/%2Fother.test", "/a/..//other.test", "/\n/other.test", "orders"])("refuses unsafe return path %j", async raw => {
  const response = await begin(raw);
  expect(response.status).toBe(400);
  expect(response.cookies.has(CONSOLE_TX_COOKIE)).toBe(false);
});

it("clears the transaction and redirects to /sign-in on missing, tampered, expired, cancelled, and mismatched callbacks before any exchange", async () => {
  vi.useFakeTimers();
  const { state, value } = await transaction();
  for (const [cookie, supplied] of [["", state], [value + "x", state], [value, ""], [value, "A".repeat(43)]] as const) {
    const result = await finish(cookie, supplied);
    expect(result.status).toBe(303);
    expect(result.headers.get("location")).toBe("/sign-in?console=expired");
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(result.headers.get("referrer-policy")).toBe("no-referrer");
    expect(result.cookies.get(CONSOLE_TX_COOKIE)?.maxAge).toBe(0);
    expect(result.cookies.has(SESSION_COOKIE_NAME)).toBe(false);
  }
  const cancelled = await callback(new NextRequest(redirectUri + "?error=access_denied&state=" + encodeURIComponent(state), {
    headers: { cookie: CONSOLE_TX_COOKIE + "=" + value },
  }));
  expect(cancelled.status).toBe(303);
  expect(cancelled.headers.get("location")).toBe("/sign-in?console=cancelled");
  expect(cancelled.cookies.get(CONSOLE_TX_COOKIE)?.maxAge).toBe(0);
  expect(cancelled.cookies.has(SESSION_COOKIE_NAME)).toBe(false);

  vi.advanceTimersByTime(600_000);
  const expired = await finish(value, state);
  expect(expired.status).toBe(303);
  expect(expired.headers.get("location")).toBe("/sign-in?console=expired");
  expect(vi.mocked(fetch).mock.calls.length).toBe(0);
});

it("redirects to /sign-in?console=store_required when Console omits store_id instead of rendering raw HTML", async () => {
  const { tx, value, state } = await transaction();
  const { calls } = mockExchange(tx.verifier, accessToken({ store_id: undefined }));
  const result = await finish(value, state);
  expect(result.status).toBe(303);
  expect(result.headers.get("location")).toBe("/sign-in?console=store_required");
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(result.headers.get("referrer-policy")).toBe("no-referrer");
  expect(result.cookies.get(CONSOLE_TX_COOKIE)?.maxAge).toBe(0);
  expect(result.cookies.has(SESSION_COOKIE_NAME)).toBe(false);
  expect(calls).toEqual(["token"]);
});

it("refuses an ID token, non-admin role, or unbound exchange cleanly via /sign-in redirects and never seals a session", async () => {
  for (const [overrides, engineStatus, expectedCode, expectedCalls] of [
    [{ nonce: "test" }, 200, "failed", ["token"]],
    [{ org_role: "member" }, 200, "role_required", ["token"]],
    [{ store_id: "other-store" }, 200, "store_unbound", ["token"]],
    [{}, 403, "store_unbound", ["token", "engine"]],
    [{}, 429, "rate_limited", ["token", "engine"]],
  ] as const) {
    const { tx, value, state } = await transaction();
    const { calls } = mockExchange(tx.verifier, accessToken(overrides), engineStatus);
    const response = await finish(value, state);
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`/sign-in?console=${expectedCode}`);
    expect(response.cookies.get(CONSOLE_TX_COOKIE)?.maxAge).toBe(0);
    expect(response.cookies.has(SESSION_COOKIE_NAME)).toBe(false);
    expect(calls).toEqual(expectedCalls);
  }
});

it("starts only with a trusted callback URL, a client ID and a session secret", async () => {
  vi.stubEnv("CONSOLE_OIDC_REDIRECT_URI", admin + "/other");
  expect(() => consoleLoginSettings()).toThrow();
  vi.stubEnv("CONSOLE_OIDC_REDIRECT_URI", redirectUri);
  vi.stubEnv("ADMIN_SESSION_SECRET", "");
  expect((await begin()).status).toBe(503);
  vi.stubEnv("ADMIN_SESSION_SECRET", randomBytes(32).toString("hex"));
  vi.stubEnv("CONSOLE_OIDC_CLIENT_ID", "");
  expect((await begin()).status).toBe(503);
});

it("uses the Console switcher only for Console sessions with an enabled, validated URL", () => {
  expect(storeSwitcherAction("staff", "console")).toEqual({ label: "Switch store in Console", href: issuer + "/stores" });
  expect(storeSwitcherAction("owner")).toEqual({ label: "General settings", href: "/settings/general" });
  expect(storeSwitcherAction("staff")).toBeNull();
  vi.stubEnv("CONSOLE_SWITCHER_URL", undefined);
  for (const role of ["owner", "staff"] as const) {
    expect(storeSwitcherAction(role, "console")).toEqual({
      label: "Switch store in Console",
      href: issuer + "/stores?app=commerce-admin",
    });
  }
  vi.stubEnv("CONSOLE_OIDC_ISSUER", "");
  expect(storeSwitcherAction("staff", "console")).toBeNull();
  for (const raw of ["http://other.test", "//other.test", "https://example.test/a/../b", issuer + "?hint=1", issuer + "#fragment"]) {
    vi.stubEnv("CONSOLE_SWITCHER_URL", raw);
    expect(() => consoleSwitcherUrl()).toThrow();
  }
  vi.stubEnv("CONSOLE_SWITCHER_URL", "http://localhost:3000/stores");
  expect(consoleSwitcherUrl()).toBe("http://localhost:3000/stores");
  vi.stubEnv("NODE_ENV", "production");
  expect(() => consoleSwitcherUrl()).toThrow();
});

it("completes browser sign-in without a static allowlist when CONSOLE_OIDC_STORE_BINDINGS_JSON is unset", async () => {
  vi.stubEnv("CONSOLE_OIDC_STORE_BINDINGS_JSON", "");
  const { state, value, tx } = await transaction("/orders");
  const { calls } = mockExchange(tx.verifier, accessToken({ org_id: "dynamic_org", store_id: "dynamic_store" }));
  const response = await finish(value, state);
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/orders");
  expect(calls).toEqual(["token", "engine"]);
});

it("refuses malformed non-string principal ids returned by console-exchange via /sign-in?console=unavailable", async () => {
  const { state, value } = await transaction();
  const token = accessToken();
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === issuer + "/api/auth/oauth2/token") return Response.json({ access_token: token });
    if (url === issuer + "/.well-known/jwks.json") return Response.json({ keys: [{ kid: "test", ...publicKey.export({ format: "jwk" }) }] });
    if (url === engine + "/admin/v1/session/console-exchange") {
      return Response.json({ key, principal: { ...principal, id: 123 }, keyExpiresAt: new Date(Date.now() + 120_000).toISOString() });
    }
    throw new Error("Unexpected request");
  });
  const response = await finish(value, state);
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/sign-in?console=unavailable");
  expect(response.cookies.has(SESSION_COOKIE_NAME)).toBe(false);
});

it.each(["false", "TRUE", undefined])("keeps standalone sign-in unchanged while dark (%s)", async flag => {
  vi.stubEnv("CONSOLE_OIDC_ENABLED", flag);
  vi.stubEnv("CONSOLE_OIDC_ISSUER", "");
  vi.stubEnv("CONSOLE_SWITCHER_URL", "bad");
  expect(consoleSwitcherUrl()).toBeUndefined();
  expect(storeSwitcherAction("staff", "console")).toBeNull();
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
  expect(storeSwitcherAction(data.principal.role, data.principal.via)).toBeNull();
});

describe("when Console opens Commerce for a store", () => {
  const storeA = "6f2c3b1a-1111-4222-8333-aaaaaaaaaaaa";
  const storeB = "6f2c3b1a-1111-4222-8333-bbbbbbbbbbbb";
  beforeEach(() => vi.stubEnv("CONSOLE_OIDC_STORE_BINDINGS_JSON", ""));

  /** Where the page gate sends a visit to `page`, or null when the page opens. */
  function visit(page: string, consoleStoreId?: string | null, method = "GET") {
    const cookie = consoleStoreId === null ? "" : SESSION_COOKIE_NAME + "=" +
      sealSession({ key, principal: { ...principal, kind: "person", role: "staff", consoleStoreId } });
    return proxy(new NextRequest(admin + page, { method, headers: { cookie } })).headers.get("location");
  }

  async function signInFor(storeId: string) {
    const response = await start(new Request(visit(`/orders?mine=1&org_id=org&store_id=${storeId}`, null)!));
    const url = new URL(response.headers.get("location")!);
    expect(url.searchParams.get("store_id")).toBe(storeA);
    const value = response.cookies.get(CONSOLE_TX_COOKIE)!.value;
    return { value, state: url.searchParams.get("state")!, verifier: unsealConsoleTransaction(value)!.verifier };
  }

  it("signs in for that store and opens the page without another round", async () => {
    const { value, state, verifier } = await signInFor(storeA.toUpperCase());
    mockExchange(verifier, accessToken({ store_id: storeA }));
    const response = await finish(value, state);
    expect(response.headers.get("location")).toBe("/orders?mine=1");
    const cookie = SESSION_COOKIE_NAME + "=" + response.cookies.get(SESSION_COOKIE_NAME)!.value;
    const open = (storeId: string) => proxy(new NextRequest(`${admin}/?store_id=${storeId}`, { headers: { cookie } })).headers.get("location");
    expect(open(storeA)).toBe(`${admin}/`);
    expect(open(storeB)).toContain(`store_id=${storeB}`);
  });

  it.each([["another store", storeB], ["no store", undefined]])("refuses a token for %s before the engine sees it", async (_, granted) => {
    const { value, state, verifier } = await signInFor(storeA);
    const { calls } = mockExchange(verifier, accessToken({ store_id: granted }));
    const response = await finish(value, state);
    expect(response.headers.get("location")).toBe("/sign-in?console=store_refused");
    expect(ended(response)).toBe(true);
    expect(calls).toEqual(["token"]);
  });

  /** Whether the answer ends the session that the person had, with its Console token. */
  function ended(response: Awaited<ReturnType<typeof finish>>) {
    const cookies = [SESSION_COOKIE_NAME, CONSOLE_TOKEN_COOKIE].map((name) => response.cookies.get(name));
    expect(new Set(cookies.map((cookie) => cookie?.maxAge)).size).toBe(1);
    return cookies.every((cookie) => cookie?.value === "" && cookie.maxAge === 0);
  }

  it.each([
    ["access_denied", "cancelled", true],
    ["invalid_request", "failed", true],
    ["server_error", "unavailable", false],
    ["temporarily_unavailable", "unavailable", false],
  ])("on %s from Console says %s, and ends the earlier session: %s", async (error, code, ends) => {
    const { value, state } = await signInFor(storeA);
    const response = await callback(new NextRequest(`${redirectUri}?error=${error}&state=${encodeURIComponent(state)}`, {
      headers: { cookie: CONSOLE_TX_COOKIE + "=" + value },
    }));
    expect(response.headers.get("location")).toBe(`/sign-in?console=${code}`);
    expect(ended(response)).toBe(ends);
  });

  it.each([
    [400, "failed", true],
    [429, "rate_limited", false],
    [503, "unavailable", false],
  ])("on %i for the token says %s, and ends the earlier session: %s", async (status, code, ends) => {
    const { value, state } = await signInFor(storeA);
    vi.stubGlobal("fetch", async () => Response.json({ error: "refused" }, { status }));
    const response = await finish(value, state);
    expect(response.headers.get("location")).toBe(`/sign-in?console=${code}`);
    expect(ended(response)).toBe(ends);
  });

  it("ends the earlier session when Commerce does not know the store", async () => {
    const { value, state, verifier } = await signInFor(storeA);
    mockExchange(verifier, accessToken({ store_id: storeA }), 403);
    const response = await finish(value, state);
    expect(response.headers.get("location")).toBe("/sign-in?console=store_unbound");
    expect(ended(response)).toBe(true);
  });

  it("starts a sign-in only for a page that names another store", () => {
    expect(visit(`/?store_id=${storeA}`, null)).toBe(`${admin}${path}/start?store_id=${storeA}&returnTo=%2F`);
    expect(visit(`/?store_id=${storeA}`)).toContain("/start?");
    expect(visit("/orders", null)).toBeNull();
    expect(visit("/?store_id=not-a-store", null)).toBeNull();
    expect(visit(`/api/admin/orders?store_id=${storeA}`, null)).toBeNull();
    expect(visit(`/?store_id=${storeA}`, null, "POST")).toBeNull();
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
    expect(visit(`/?store_id=${storeA}`, null)).toBeNull();
    expect(visit(`/?store_id=${storeA}`, storeA)).toBeNull();
  });

  it("takes the store out of the address once the session is for it", () => {
    const page = visit(`/orders?mine=1&org_id=org&store_id=${storeA}`, storeA);
    expect(page).toBe(`${admin}/orders?mine=1`);
    expect(visit(page!.slice(admin.length), storeB)).toBeNull();
    expect(visit(page!.slice(admin.length), null)).toBeNull();
  });

  it("opens the start page when the address is too long to return to", async () => {
    const response = await start(new Request(visit(`/orders?q=${"x".repeat(1600)}&store_id=${storeA}`, null)!));
    expect(response.status).toBe(302);
    expect(unsealConsoleTransaction(response.cookies.get(CONSOLE_TX_COOKIE)!.value)!.returnTo).toBe("/");
  });

  it("ignores duplicate store_id parameters in both the page gate and sign-in start", async () => {
    expect(visit(`/?store_id=${storeA}&store_id=${storeB}`, null)).toBeNull();
    const response = await start(new Request(`${admin}${path}/start?store_id=${storeA}&store_id=${storeB}`));
    expect(response.status).toBe(302);
    const authorize = new URL(response.headers.get("location")!);
    expect(authorize.searchParams.has("store_id")).toBe(false);
    expect(unsealConsoleTransaction(response.cookies.get(CONSOLE_TX_COOKIE)!.value)!.storeId).toBeUndefined();
  });

  it("sends /sign-in links with a store back to / and sets no-referrer on the proxy redirect", () => {
    const res = proxy(new NextRequest(`${admin}/sign-in?console=store_refused&store_id=${storeA}`));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${admin}${path}/start?store_id=${storeA}&returnTo=%2F`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("leaves existing cookies untouched when a standalone sign-in without store_id fails", async () => {
    const startRes = await start(new Request(`${admin}${path}/start`));
    const url = new URL(startRes.headers.get("location")!);
    const txCookie = startRes.cookies.get(CONSOLE_TX_COOKIE)!.value;
    const response = await callback(new NextRequest(`${redirectUri}?error=access_denied&state=${encodeURIComponent(url.searchParams.get("state")!)}`, {
      headers: { cookie: CONSOLE_TX_COOKIE + "=" + txCookie },
    }));
    expect(response.headers.get("location")).toBe("/sign-in?console=cancelled");
    expect(response.cookies.get(SESSION_COOKIE_NAME)).toBeUndefined();
    expect(response.cookies.get(CONSOLE_TOKEN_COOKIE)).toBeUndefined();
  });

  it("derives principal.name from verified Console identity name when exchange returns a blank name or subject ID", async () => {
    const { state, value, tx } = await transaction();
    const token = accessToken({ sub: "usr_raw_id_123", name: "Ada Lovelace", email: "ada@example.test" });
    const keyExpiresAt = new Date(Date.now() + 120_000).toISOString();
    vi.stubGlobal("fetch", async (url: string) => {
      if (url === issuer + "/api/auth/oauth2/token") return Response.json({ access_token: token });
      if (url === issuer + "/.well-known/jwks.json") return Response.json({ keys: [{ kid: "test", ...publicKey.export({ format: "jwk" }) }] });
      if (url === engine + "/admin/v1/session/console-exchange") {
        return Response.json({ key, principal: { ...principal, name: "usr_raw_id_123" }, keyExpiresAt });
      }
      throw new Error(`Unexpected request: ${url} (${tx.verifier})`);
    });
    const response = await finish(value, state);
    expect(response.status).toBe(303);
    const data = unsealSession(response.cookies.get(SESSION_COOKIE_NAME)!.value)!;
    expect(data.principal.name).toBe("Ada Lovelace");
    expect(data.principal.email).toBe("ada@example.test");
  });
});
