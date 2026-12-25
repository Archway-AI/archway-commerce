import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { govKeys, govReceipts, govRequests, shops } from "../db/schema.ts";
import { accessForKey, looksLikeKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";

const path = "/admin/v1/session/console-exchange";
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const issuer = createServer((req, res) => {
  if (req.url !== "/.well-known/jwks.json") return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "current", alg: "RS256" }] }));
});
const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64url");
const seconds = () => Math.floor(Date.now() / 1000);

describe("Console person key exchange", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Hono;
  let orgId: string;
  let origin: string;
  let env: NodeJS.ProcessEnv;
  const restore = setLogSink(() => {});

  before(async () => {
    t = await testDatabase("exchange");
    orgId = (await seedShop(t.db, { stockA: 1 })).orgId;
    await new Promise<void>(resolve => issuer.listen(0, "127.0.0.1", resolve));
    const address = issuer.address();
    assert.ok(address && typeof address !== "string");
    origin = `http://127.0.0.1:${address.port}`;
    env = {
      ARCHWAY_CONSOLE_OIDC_ENABLED: "true",
      ARCHWAY_CONSOLE_OIDC_ISSUER: origin,
      ARCHWAY_CONSOLE_OIDC_AUDIENCE: "commerce",
      ARCHWAY_CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify([{ consoleOrgId: "org", consoleStoreId: "store", shopOrgId: orgId }]),
    };
    app = await createShopApp(t.db, { env });
  });

  after(async () => {
    issuer.close();
    restore();
    await t?.drop();
  });

  function jwt(over: Record<string, unknown> = {}, key = privateKey) {
    const payload = {
      iss: origin, aud: "commerce", sub: "person", actor_kind: "person", name: "Olive", iat: seconds(), exp: seconds() + 7200,
      org_id: "org", org_role: "owner", store_id: "store", store_role: "admin", ...over,
    };
    const message = encode({ alg: "RS256", kid: "current" }) + "." + encode(payload);
    return message + "." + sign("RSA-SHA256", Buffer.from(message), key).toString("base64url");
  }

  const exchange = (token: string, server = app) => server.request(path + "?org_id=org&store_id=store&role=owner", {
    method: "POST", headers: { authorization: "Bearer " + token, "x-store-id": "store", "x-org-role": "owner" },
  });

  test("is dark by default and never accepts a platform key or an invalid token", async () => {
    const dark = await createShopApp(t.db, { env: {} });
    assert.equal((await exchange(jwt(), dark)).status, 404);
    const forged = jwt({}, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey);
    for (const token of ["cmplat_" + randomBytes(32).toString("base64url"), forged, jwt({ nonce: "id" }), jwt({ token_use: "id" }), jwt({ exp: seconds() - 1 }),
      jwt({ aud: "another" }), jwt({ iss: origin + "/" }), jwt({ nbf: seconds() + 60 }), jwt({ iat: seconds() + 60 })]) {
      assert.equal((await exchange(token)).status, 401);
    }
  });

  test("does not accept missing or ambiguous server mappings", async () => {
    const binding = { consoleOrgId: "org", consoleStoreId: "store", shopOrgId: orgId };
    for (const [rows, expected] of [[[], 403], [[binding, binding], 503], [[{ ...binding, shopOrgId: "invalid" }], 503]] as const) {
      const configured = await createShopApp(t.db, { env: { ...env, ARCHWAY_CONSOLE_OIDC_STORE_BINDINGS_JSON: JSON.stringify(rows) } });
      assert.equal((await exchange(jwt(), configured)).status, expected);
    }
  });

  test("requires a person, an allowed role and the bound pair from the JWT alone", async () => {
    for (const over of [{ actor_kind: "agent" }, { org_role: "member" }, { store_id: undefined }, { store_role: "" }, { org_id: "other" }, { store_id: "other" }]) {
      assert.equal((await exchange(jwt(over))).status, 403);
    }
    assert.equal((await t.db.select().from(govKeys)).length, 0);
  });

  test("mints the mapped role for the shorter of token lifetime and one hour, with no credentials in the ledger", async () => {
    let principalId: string | undefined;
    for (const [orgRole, role, lifetime] of [["owner", "owner", 7200], ["admin", "staff", 300]] as const) {
      const exp = seconds() + lifetime;
      const token = jwt({ org_role: orgRole, exp });
      const start = Date.now();
      const res = await exchange(token);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const { key, keyExpiresAt, principal } = await res.json();
      assert.ok(looksLikeKey(key));
      assert.equal(principal.orgId, orgId);
      assert.equal(principal.name, "Olive");
      assert.equal(principal.role, role);
      const end = Date.parse(keyExpiresAt);
      assert.ok(end >= Math.min(exp * 1000, start + 3_600_000));
      assert.ok(end <= Math.min(exp * 1000, Date.now() + 3_600_000));
      const access = await accessForKey(t.db, orgId, key);
      assert.ok(access);
      assert.equal(access.actor.id, principal.id);
      assert.equal(access.actor.kind, "person");
      assert.equal(access.actor.role, role);
      principalId ??= access.actor.principalId;
      assert.equal(access.actor.principalId, principalId);
      assert.equal(await accessForKey(t.db, orgId, key, new Date(end)), null);
      const requests = await t.db.select().from(govRequests);
      const receipts = await t.db.select().from(govReceipts);
      const row = requests.find(r => r.id === res.headers.get("x-governance-request"));
      assert.equal(row?.action, "cm.session.console_exchange");
      assert.equal(row?.level, 2);
      assert.equal(row?.requesterId, "console:person");
      assert.equal(row?.status, "executed");
      const ledger = JSON.stringify([requests, receipts]);
      assert.ok(!ledger.includes(key) && !ledger.includes(token));
    }
  });

  test("never shows the Console user ID as a name", async () => {
    for (const [over, shown] of [[{ email: "olive@example.com" }, "Olive"], [{ name: undefined, email: "olive@example.com" }, "olive@example.com"], [{ name: " " }, "Console user"]] as const) {
      const res = await exchange(jwt(over));
      assert.equal(res.status, 200);
      assert.equal((await res.json()).principal.name, shown);
    }
  });

  test("bounds attempts by source address and verified subject", async () => {
    const limited = await createShopApp(t.db, { env: { ...env, TRUST_PROXY: "true" } });
    const request = (ip: string, token: string) => limited.request(path, {
      method: "POST", headers: { authorization: "Bearer " + token, "x-real-ip": ip },
    });
    for (let i = 0; i < 60; i++) assert.equal((await request("192.0.2.1", "invalid")).status, 401);
    assert.equal((await request("192.0.2.1", jwt())).status, 429);
    const token = jwt({ sub: "limited" });
    for (let i = 0; i < 10; i++) assert.equal((await request("192.0.2.2", token)).status, 200);
    assert.equal((await request("192.0.2.3", token)).status, 429);
  });

  test("a disabled binding cannot mint a key", async () => {
    await t.db.update(shops).set({ disabledAt: new Date() }).where(eq(shops.orgId, orgId));
    const before = await t.db.select().from(govKeys);
    assert.equal((await exchange(jwt())).status, 403);
    assert.equal((await t.db.select().from(govKeys)).length, before.length);
  });
});
