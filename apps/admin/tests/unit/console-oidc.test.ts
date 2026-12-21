// Console Phase 3 OIDC, dark launch (contract: archway-console PR #23, 4cd54d1b). Off by default with no change to cookie sign-in; when on, an
// RS256-only Console access token for this resource, from a person who owns or administers the org, reaches exactly the one store Console names and
// this deployment binds. No store_id means no store, and query or header hints never stand in for the token.
import { createHmac, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  consoleOidcSettings,
  ConsoleOidcConfigError,
  jwksKeySource,
  verifyConsoleAccessToken,
  type ConsoleOidcConfig,
  type KeySource,
} from "../../src/lib/console-oidc.ts";

vi.mock("next/headers", () => ({ cookies: vi.fn(async () => { throw new Error("the cookie session must not be read"); }) }));
vi.mock("../../src/lib/engine.ts", () => ({ sessionState: vi.fn(async () => { throw new Error("the engine session must not be read"); }) }));

import { consoleRoutePrincipal } from "../../src/lib/principal.ts";

const ISSUER = "https://console.archwayai.test";
const AUDIENCE = "archway-commerce";
const NOW = Date.UTC(2026, 11, 17, 12);
const nowS = NOW / 1000;
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const config: ConsoleOidcConfig = { issuer: ISSUER, audience: AUDIENCE, jwksUrl: `${ISSUER}/.well-known/jwks.json`, bindings: [{ orgId: "org_1", storeId: "store_1" }] };
const keys: KeySource = async (kid) => (kid === "k1" ? publicKey : null);

const env = {
  CONSOLE_OIDC_ENABLED: "true", CONSOLE_OIDC_ISSUER: ISSUER, CONSOLE_OIDC_AUDIENCE: AUDIENCE, NODE_ENV: "production",
  CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify(config.bindings),
} as unknown as NodeJS.ProcessEnv;

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const claims = (over: Record<string, unknown> = {}) => ({
  iss: ISSUER, aud: AUDIENCE, sub: "user_1", iat: nowS - 10, nbf: nowS - 10, exp: nowS + 300,
  actor_kind: "person", org_id: "org_1", org_role: "owner", store_id: "store_1", store_role: "owner", email: "owner@example.com", ...over,
});
function rs256(payload: Record<string, unknown>, header: Record<string, unknown> = {}, key: KeyObject = privateKey) {
  const input = `${b64({ alg: "RS256", typ: "JWT", kid: "k1", ...header })}.${b64(payload)}`;
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")}`;
}
const without = (key: string) => { const c: Record<string, unknown> = claims(); delete c[key]; return c; };
const check = (token: string, now = NOW) => verifyConsoleAccessToken(token, config, keys, now);

describe("Console OIDC is off by default", () => {
  it.each([undefined, "", "false", "1", "TRUE", "yes", " true"])("CONSOLE_OIDC_ENABLED=%s leaves it off, and ignores every other setting", (flag) => {
    expect(consoleOidcSettings({ CONSOLE_OIDC_ENABLED: flag, CONSOLE_OIDC_ISSUER: "not a url" } as unknown as NodeJS.ProcessEnv)).toEqual({ enabled: false });
  });

  it("returns null while off, without touching the request, so routes keep their cookie session", async () => {
    const req = new Request("https://admin.test/api/x?org_id=org_1&store_id=store_1", { headers: { authorization: `Bearer ${rs256(claims())}` } });
    await expect(consoleRoutePrincipal(req, {} as unknown as NodeJS.ProcessEnv)).resolves.toBeNull();
    await expect(consoleRoutePrincipal(req, { CONSOLE_OIDC_ENABLED: "false" } as unknown as NodeJS.ProcessEnv)).resolves.toBeNull();
  });
});

describe("Console OIDC settings fail closed when on", () => {
  it("reads a complete configuration, with the JWKS URL defaulting to Console's", () => {
    expect(consoleOidcSettings(env)).toEqual({ enabled: true, config });
  });

  it.each([
    ["no issuer", { CONSOLE_OIDC_ISSUER: undefined }],
    ["an http issuer in production", { CONSOLE_OIDC_ISSUER: "http://console.archwayai.test" }],
    ["an http loopback issuer in production", { CONSOLE_OIDC_ISSUER: "http://localhost:3000" }],
    ["an issuer with a trailing slash", { CONSOLE_OIDC_ISSUER: `${ISSUER}/` }],
    ["an issuer with a path", { CONSOLE_OIDC_ISSUER: `${ISSUER}/auth` }],
    ["an issuer with a query", { CONSOLE_OIDC_ISSUER: `${ISSUER}?x=1` }],
    ["an issuer with credentials", { CONSOLE_OIDC_ISSUER: "https://u:p@console.archwayai.test" }],
    ["no audience", { CONSOLE_OIDC_AUDIENCE: "" }],
    ["a JWKS URL on another origin", { CONSOLE_OIDC_JWKS_URL: "https://evil.test/.well-known/jwks.json" }],
    ["an empty store binding list", { CONSOLE_OIDC_STORE_BINDINGS_JSON: "[]" }],
    ["store bindings that are not JSON", { CONSOLE_OIDC_STORE_BINDINGS_JSON: "org_1:store_1" }],
    ["store bindings that are not an array", { CONSOLE_OIDC_STORE_BINDINGS_JSON: '{"orgId":"org_1","storeId":"store_1"}' }],
    ["a binding without a store", { CONSOLE_OIDC_STORE_BINDINGS_JSON: '[{"orgId":"org_1"}]' }],
    ["a binding with an invalid store id", { CONSOLE_OIDC_STORE_BINDINGS_JSON: '[{"orgId":"org_1","storeId":"store 1"}]' }],
  ])("refuses %s", (_name, over) => {
    expect(() => consoleOidcSettings({ ...env, ...over } as unknown as NodeJS.ProcessEnv)).toThrow(ConsoleOidcConfigError);
  });

  it.each([undefined, "", "  \n"])("leaves the store binding to the engine when CONSOLE_OIDC_STORE_BINDINGS_JSON is %j", (raw) => {
    expect(consoleOidcSettings({ ...env, CONSOLE_OIDC_STORE_BINDINGS_JSON: raw } as unknown as NodeJS.ProcessEnv)).toEqual({ enabled: true, config: { ...config, bindings: null } });
  });

  it("allows an http loopback issuer outside production only", () => {
    const local = { ...env, NODE_ENV: "development", CONSOLE_OIDC_ISSUER: "http://localhost:3000" } as unknown as NodeJS.ProcessEnv;
    expect(consoleOidcSettings(local)).toMatchObject({ enabled: true, config: { jwksUrl: "http://localhost:3000/.well-known/jwks.json" } });
  });

  it("throws from the route instead of falling back to the cookie session", async () => {
    const req = new Request("https://admin.test/api/x", { headers: { authorization: `Bearer ${rs256(claims())}` } });
    await expect(consoleRoutePrincipal(req, { ...env, CONSOLE_OIDC_AUDIENCE: "" } as unknown as NodeJS.ProcessEnv, keys)).rejects.toThrow(ConsoleOidcConfigError);
  });
});

describe("Console access token verification", () => {
  it("accepts a valid RS256 single-store token and binds it to that store", async () => {
    await expect(check(rs256(claims()))).resolves.toEqual({
      ok: true, expiresAt: nowS + 300,
      identity: { subject: "user_1", orgId: "org_1", orgRole: "owner", storeId: "store_1", storeRole: "owner", email: "owner@example.com", name: null },
    });
    await expect(check(rs256(claims({ org_role: "admin", store_role: "admin" })))).resolves.toMatchObject({ ok: true, identity: { orgRole: "admin" } });
  });

  it("accepts Console's userinfo endpoint beside this resource in aud, and nothing else", async () => {
    await expect(check(rs256(claims({ aud: [AUDIENCE, `${ISSUER}/api/auth/oauth2/userinfo`] })))).resolves.toMatchObject({ ok: true });
    for (const aud of [[AUDIENCE, "archway-convert"], ["archway-convert"], [], [AUDIENCE, AUDIENCE], "archway-commerce ", 42]) {
      await expect(check(rs256(claims({ aud })))).resolves.toMatchObject({ ok: false, status: 401 });
    }
  });

  it.each([undefined, "JWT", "at+jwt", "application/at+jwt"])("accepts a Console access token with typ %s", async (typ) => {
    await expect(check(rs256(claims(), { typ }))).resolves.toMatchObject({ ok: true });
  });

  it.each([
    ["id+jwt", {}],
    ["JWT", { nonce: "login-challenge" }],
    ["JWT", { at_hash: "access-token-hash" }],
    ["JWT", { c_hash: "code-hash" }],
  ] as const)("refuses an ID token with typ %s and claims %j even with the resource audience and store claims", async (typ, extra) => {
    await expect(check(rs256(claims(extra), { typ }))).resolves.toMatchObject({ ok: false, status: 401 });
  });

  it("refuses HS256, including one keyed with the RSA public key", async () => {
    const input = `${b64({ alg: "HS256", typ: "JWT", kid: "k1" })}.${b64(claims())}`;
    const secret = publicKey.export({ type: "spki", format: "pem" });
    const token = `${input}.${createHmac("sha256", secret).update(input).digest("base64url")}`;
    await expect(check(token)).resolves.toEqual({ ok: false, status: 401, error: "Console token must be signed with RS256." });
  });

  it.each(["none", "None", "RS384", "PS256", "ES256", undefined])("refuses alg %s", async (alg) => {
    const token = `${b64({ alg, typ: "JWT", kid: "k1" })}.${b64(claims())}.`;
    await expect(check(token)).resolves.toMatchObject({ ok: false, status: 401 });
  });

  it("refuses a bad signature, an unknown kid, a missing kid and a token signed by another key", async () => {
    const good = rs256(claims());
    await expect(check(`${good.slice(0, -4)}AAAA`)).resolves.toMatchObject({ ok: false, status: 401 });
    await expect(check(rs256(claims(), { kid: "k2" }))).resolves.toMatchObject({ ok: false, status: 401, error: "Console token is signed with an unknown key." });
    await expect(check(rs256(claims(), { kid: undefined }))).resolves.toMatchObject({ ok: false, status: 401 });
    await expect(check(rs256(claims(), {}, other.privateKey))).resolves.toMatchObject({ ok: false, status: 401, error: "Console token signature is invalid." });
    const [h, , s] = good.split(".");
    await expect(check(`${h}.${b64(claims({ store_id: "store_2" }))}.${s}`)).resolves.toMatchObject({ ok: false, status: 401 });
    await expect(check("a.b")).resolves.toMatchObject({ ok: false, status: 401 });
  });

  it("refuses a wrong issuer or audience", async () => {
    for (const iss of ["https://evil.test", `${ISSUER}/`, undefined]) await expect(check(rs256(claims({ iss })))).resolves.toMatchObject({ ok: false, status: 401 });
    await expect(check(rs256(claims({ aud: "archway-convert" })))).resolves.toMatchObject({ ok: false, status: 401, error: "Console token is for another resource." });
  });

  it("refuses an expired token, allowing 30 seconds of clock skew, and a token not valid yet", async () => {
    await expect(check(rs256(claims({ exp: nowS - 31 })))).resolves.toEqual({ ok: false, status: 401, error: "Console token has expired." });
    await expect(check(rs256(claims({ exp: nowS - 29 })))).resolves.toMatchObject({ ok: true });
    await expect(check(rs256(without("exp")))).resolves.toMatchObject({ ok: false, status: 401 });
    await expect(check(rs256(claims({ nbf: nowS + 120 })))).resolves.toMatchObject({ ok: false, status: 401 });
    await expect(check(rs256(claims({ iat: nowS + 120 })))).resolves.toMatchObject({ ok: false, status: 401 });
  });

  it("refuses an actor that is not a person, and an org member who is not an owner or admin", async () => {
    for (const actor_kind of ["agent", "service", "Person", undefined]) {
      await expect(check(rs256(claims({ actor_kind })))).resolves.toMatchObject({ ok: false, status: 403 });
    }
    await expect(check(rs256(claims({ org_role: "member" })))).resolves.toMatchObject({ ok: false, status: 403 });
    await expect(check(rs256(without("sub")))).resolves.toMatchObject({ ok: false, status: 401 });
    await expect(check(rs256(claims({ org_id: "org 1" })))).resolves.toMatchObject({ ok: false, status: 401 });
  });

  it("gives no store access with 403 when Console names no store (the org has none or several), and never picks one", async () => {
    await expect(check(rs256(without("store_id")))).resolves.toEqual({
      ok: false, status: 403, reason: "store_required", error: "Select or bind a store in Console: this organization has no single installed Commerce store.",
    });
    const noStore = claims(); delete (noStore as Record<string, unknown>).store_id; delete (noStore as Record<string, unknown>).store_role;
    await expect(check(rs256(noStore))).resolves.toMatchObject({ ok: false, status: 403 });
    await expect(check(rs256(without("store_role")))).resolves.toMatchObject({ ok: false, status: 403 });
    await expect(check(rs256(claims({ store_id: "" })))).resolves.toMatchObject({ ok: false, status: 403 });
  });

  it("refuses a store this deployment does not bind, or a bound store under another org", async () => {
    await expect(check(rs256(claims({ store_id: "store_2" })))).resolves.toMatchObject({ ok: false, status: 403, error: "This Console store is not bound to this Commerce deployment." });
    await expect(check(rs256(claims({ org_id: "org_2" })))).resolves.toMatchObject({ ok: false, status: 403 });
  });

  it("checks every claim but no binding when bindings are null, so the engine decides the store", async () => {
    const open = (token: string) => verifyConsoleAccessToken(token, { ...config, bindings: null }, keys, NOW);
    await expect(open(rs256(claims({ org_id: "org_2", store_id: "store_2" })))).resolves.toMatchObject({ ok: true, identity: { orgId: "org_2", storeId: "store_2" } });
    await expect(open(rs256(without("store_id")))).resolves.toMatchObject({ ok: false, status: 403, reason: "store_required" });
    await expect(open(rs256(claims({ actor_kind: "agent" })))).resolves.toMatchObject({ ok: false, status: 403 });
    await expect(open(rs256(claims({ org_role: "member" })))).resolves.toMatchObject({ ok: false, status: 403 });
    await expect(open(rs256(claims({ iss: "https://evil.test" })))).resolves.toMatchObject({ ok: false, status: 401 });
    await expect(open(rs256(claims({ aud: "other" })))).resolves.toMatchObject({ ok: false, status: 401 });
    await expect(open(rs256(claims({ exp: nowS - 600 })))).resolves.toMatchObject({ ok: false, status: 401 });
    await expect(open(rs256(claims(), {}, other.privateKey))).resolves.toMatchObject({ ok: false, status: 401 });
  });
});

describe("Console OIDC on a route", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });
  const route = (url: string, headers: Record<string, string>) => consoleRoutePrincipal(new Request(url, { headers }), env, keys);

  it("authorizes from the token alone and ignores org_id / store_id hints in the query and X-* headers", async () => {
    const identity = await route("https://admin.test/api/x?org_id=org_2&store_id=store_2", {
      authorization: `Bearer ${rs256(claims())}`, "x-console-org-id": "org_2", "x-store-id": "store_2",
    });
    expect(identity).toMatchObject({ orgId: "org_1", storeId: "store_1" });
  });

  it("answers 403 to a token without store_id even when the query names a bound store", async () => {
    const res = await route("https://admin.test/stores?org_id=org_1&store_id=store_1", { authorization: `Bearer ${rs256(without("store_id"))}`, "x-store-id": "store_1" });
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(403);
  });

  it("answers 401 with a Bearer challenge to a missing or expired token, and never reads the cookie session", async () => {
    for (const headers of [{}, { cookie: "archway_admin_session=x" }, { authorization: `Bearer ${rs256(claims({ exp: nowS - 600 }))}` }, { authorization: "Basic dTpw" }]) {
      const res = (await route("https://admin.test/api/x?store_id=store_1", headers)) as Response;
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
    }
  });

  it("answers 503 when Console's keys cannot be fetched, instead of trusting the token", async () => {
    const res = (await consoleRoutePrincipal(
      new Request("https://admin.test/api/x", { headers: { authorization: `Bearer ${rs256(claims())}` } }), env, async () => { throw new Error("timeout"); },
    )) as Response;
    expect(res.status).toBe(503);
  });

  it.each([undefined, "", "  \n"])("answers 503 and never an identity when CONSOLE_OIDC_STORE_BINDINGS_JSON is %j", async (raw) => {
    const open = { ...env, CONSOLE_OIDC_STORE_BINDINGS_JSON: raw } as unknown as NodeJS.ProcessEnv;
    const res = await consoleRoutePrincipal(new Request("https://admin.test/api/x", { headers: { authorization: `Bearer ${rs256(claims())}` } }), open, keys);
    expect(res).toBeInstanceOf(Response);
    expect((res as Response).status).toBe(503);
    await expect((res as Response).json()).resolves.toEqual({ error: "Direct Console bearer authentication requires CONSOLE_OIDC_STORE_BINDINGS_JSON." });
  });
});

describe("Console JWKS key source", () => {
  const jwk = (key: KeyObject, kid: string, over: Record<string, unknown> = {}) => ({ ...key.export({ format: "jwk" }), kid, use: "sig", alg: "RS256", ...over });
  const serve = (...sets: unknown[][]) => {
    const fetcher = vi.fn(async () => Response.json({ keys: sets.length > 1 ? sets.shift() : sets[0] }));
    return fetcher;
  };

  it("caches the key set and refetches it for a rotated kid, at most every 30 seconds", async () => {
    let now = 0;
    const fetcher = serve([jwk(publicKey, "k1")], [jwk(publicKey, "k1"), jwk(other.publicKey, "k2")]);
    const source = jwksKeySource(config.jwksUrl, fetcher as unknown as typeof fetch, () => now);
    expect(await source("k1")).toBeTruthy();
    expect(await source("k1")).toBeTruthy();
    expect(fetcher).toHaveBeenCalledTimes(1);
    now = 10_000;
    expect(await source("k2")).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(1);
    now = 31_000;
    expect(await source("k2")).toBeTruthy();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0]).toMatchObject([config.jwksUrl, { redirect: "error" }]);
  });

  it("shares one rotation fetch across concurrent unknown kids", async () => {
    let now = 0;
    const fetcher = serve([jwk(publicKey, "k1")], [jwk(other.publicKey, "k2")]);
    const source = jwksKeySource(config.jwksUrl, fetcher as unknown as typeof fetch, () => now);
    await source("k1");
    now = 31_000;
    const results = await Promise.all(["k2", "missing", "k2", "another"].map(source));
    expect(results).toEqual([expect.anything(), null, expect.anything(), null]);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("returns 503 without retrying or using stale keys during the failure cooldown, then recovers", async () => {
    let now = 0;
    const fetcher = serve([jwk(publicKey, "k1")]);
    const source = jwksKeySource(config.jwksUrl, fetcher as unknown as typeof fetch, () => now);
    const verify = () => verifyConsoleAccessToken(rs256(claims()), config, source, NOW);
    await expect(verify()).resolves.toMatchObject({ ok: true });
    now = 601_000;
    fetcher.mockRejectedValueOnce(new Error("timeout"));
    await expect(verify()).resolves.toMatchObject({ ok: false, status: 503 });
    now += 4_999;
    await expect(verify()).resolves.toMatchObject({ ok: false, status: 503 });
    expect(fetcher).toHaveBeenCalledTimes(2);
    now += 1;
    await expect(verify()).resolves.toMatchObject({ ok: true });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("skips keys that are not RS256 RSA signing keys of 2048 bits or more", async () => {
    const small = generateKeyPairSync("rsa", { modulusLength: 1024 }).publicKey;
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey;
    const fetcher = serve([jwk(publicKey, "enc", { use: "enc" }), jwk(publicKey, "ps", { alg: "PS256" }), jwk(small, "small"), { ...ec.export({ format: "jwk" }), kid: "ec" }, { kty: "oct", k: "c2VjcmV0", kid: "oct" }]);
    const source = jwksKeySource(config.jwksUrl, fetcher as unknown as typeof fetch, () => 0);
    for (const kid of ["enc", "ps", "small", "ec", "oct"]) expect(await source(kid)).toBeNull();
  });

  it("throws when Console's key set cannot be fetched", async () => {
    const source = jwksKeySource(config.jwksUrl, (async () => new Response("down", { status: 502 })) as unknown as typeof fetch, () => 0);
    await expect(source("k1")).rejects.toThrow();
  });
});
