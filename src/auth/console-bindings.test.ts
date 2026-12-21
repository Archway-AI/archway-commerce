// Durable Console store bindings (db/0849) through the real routes: the platform binds, reads and unbinds a pair, the Console exchange signs in
// through the database binding before the static configuration, and unbinding or disabling the shop revokes every key the exchange minted and no
// other. Each test runs twice: with app code on the owner login, and on a NOSUPERUSER NOBYPASSRLS login under forced row-level security, where
// another shop's binding is invisible to the transaction that binds. Setup and assertions stay on the owner login.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, before, test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { testDatabase } from "../checkout/test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { runMigrationFile } from "../db/migration-sql.ts";
import { consoleBindings, govKeys, outbox } from "../db/schema.ts";
import { accessForKey, createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { lockConsoleShop } from "./console-bindings.ts";

const platformKey = "cmplat_" + randomBytes(32).toString("base64url");
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const issuer = createServer((req, res) => {
  if (req.url !== "/.well-known/jwks.json") return res.writeHead(404).end();
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "current", alg: "RS256" }] }));
});
let origin: string;
const restore = setLogSink(() => {});
before(async () => {
  await new Promise<void>(resolve => issuer.listen(0, "127.0.0.1", resolve));
  const address = issuer.address();
  assert.ok(address && typeof address !== "string");
  origin = `http://127.0.0.1:${address.port}`;
});
after(() => {
  issuer.close();
  restore();
});

const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64url");
const seconds = () => Math.floor(Date.now() / 1000);
function jwt(consoleOrgId: string, consoleStoreId: string) {
  const payload = {
    iss: origin, aud: "commerce", sub: "person-" + randomUUID(), actor_kind: "person", name: "Olive", iat: seconds(), exp: seconds() + 3600,
    org_id: consoleOrgId, org_role: "owner", store_id: consoleStoreId, store_role: "admin",
  };
  const message = encode({ alg: "RS256", kid: "current" }) + "." + encode(payload);
  return message + "." + sign("RSA-SHA256", Buffer.from(message), privateKey).toString("base64url");
}

let databases = 0;
/** A test database, and the app on the owner login or on a restricted login (forced row-level security). */
async function harness(t: TestContext, mode: "owner" | "restricted") {
  const tag = `cbind_${mode}_${databases++}`;
  let admin: Awaited<ReturnType<typeof testDatabase>>;
  let appDb: typeof admin.db;
  if (mode === "owner") {
    admin = await testDatabase(tag);
    t.after(() => admin.drop());
    appDb = admin.db;
  } else {
    const restricted = await restrictedTestDatabase(t, tag);
    admin = restricted.admin;
    appDb = restricted.app.db;
  }
  const env = {
    ARCHWAY_PLATFORM_ADMIN_KEY: platformKey, ARCHWAY_CONSOLE_OIDC_ENABLED: "true", ARCHWAY_CONSOLE_OIDC_ISSUER: origin,
    ARCHWAY_CONSOLE_OIDC_AUDIENCE: "commerce", ARCHWAY_CONSOLE_OIDC_STORE_BINDINGS_JSON: "[]",
  };
  const app = await createShopApp(appDb, { env }) as unknown as Hono;
  const platform = (method: string, path: string, body?: unknown, key = platformKey) => app.request("/admin/v1/platform/shops" + path, {
    method, headers: { authorization: "Bearer " + key, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const createShop = async () => {
    const response = await platform("POST", "", { name: "Console shop", handle: "console-" + randomUUID() });
    assert.equal(response.status, 201, await response.clone().text());
    return await response.json() as { orgId: string; staffKey: string };
  };
  const bind = (orgId: string, consoleOrgId: string, consoleStoreId: string) => platform("POST", `/${orgId}/console-binding`, { consoleOrgId, consoleStoreId });
  const exchange = async (consoleOrgId: string, consoleStoreId: string, bindings?: unknown[] | string) => {
    // `bindings`: the same database, served by an app whose static configuration names these pairs (or is this raw text).
    const json = typeof bindings === "string" ? bindings : JSON.stringify(bindings);
    const server = bindings ? await createShopApp(appDb, { env: { ...env, ARCHWAY_CONSOLE_OIDC_STORE_BINDINGS_JSON: json } }) as unknown as Hono : app;
    return server.request("/admin/v1/session/console-exchange", { method: "POST", headers: { authorization: "Bearer " + jwt(consoleOrgId, consoleStoreId) } });
  };
  const events = async (orgId: string, topic: string) => (await admin.db.select().from(outbox).where(and(eq(outbox.orgId, orgId), eq(outbox.topic, topic)))).map(e => e.payload);
  return { admin, app, platform, createShop, bind, exchange, events };
}

/** Waits until `count` sessions of this test's database wait for a lock. */
async function blocked(admin: { pool: { query: (sql: string) => Promise<{ rows: { n: number }[] }> } }, count: number) {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 20))) {
    const { rows: [{ n }] } = await admin.pool.query(`select count(*)::int as n from pg_locks l
      join pg_stat_activity a on a.pid = l.pid where not l.granted and a.datname = current_database()`);
    if (n >= count) return;
  }
  assert.fail(`expected ${count} sessions waiting for a lock`);
}

for (const mode of ["owner", "restricted"] as const) {
  test(`binding a Console store: validation, idempotence, TAKEN across shops and CONFLICT within one (${mode})`, async (t) => {
    const h = await harness(t, mode);
    const a = await h.createShop();
    const b = await h.createShop();
    const pair = { consoleOrgId: "org-" + randomUUID(), consoleStoreId: "store:1" };

    assert.equal((await h.platform("GET", `/${a.orgId}/console-binding`, undefined, "cmplat_" + randomBytes(32).toString("base64url"))).status, 401);
    for (const body of [{ consoleOrgId: "bad id", consoleStoreId: "s" }, { consoleOrgId: "o" }, { consoleOrgId: "o", consoleStoreId: "x".repeat(129) }]) {
      assert.equal((await h.platform("POST", `/${a.orgId}/console-binding`, body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await h.bind(randomUUID(), pair.consoleOrgId, pair.consoleStoreId)).status, 404, "no such shop");

    const first = await h.bind(a.orgId, pair.consoleOrgId, pair.consoleStoreId);
    assert.equal(first.status, 200, await first.clone().text());
    assert.deepEqual(await first.json(), { orgId: a.orgId, ...pair, changed: true });
    const again = await h.bind(a.orgId, pair.consoleOrgId, pair.consoleStoreId);
    assert.deepEqual(await again.json(), { orgId: a.orgId, ...pair, changed: false });
    assert.deepEqual(await h.events(a.orgId, "shop/console_bind"), [{ orgId: a.orgId, ...pair }], "an idempotent bind queues no second event");

    const read = await h.platform("GET", `/${a.orgId}/console-binding`);
    assert.equal(read.headers.get("cache-control"), "no-store");
    const { binding } = await read.json();
    assert.equal(binding.consoleOrgId, pair.consoleOrgId);
    assert.equal(binding.consoleStoreId, pair.consoleStoreId);
    assert.deepEqual(await (await h.platform("GET", `/${b.orgId}/console-binding`)).json(), { orgId: b.orgId, binding: null });

    // Shop B's transaction cannot see shop A's row under row-level security; the pair is still refused as taken.
    const taken = await h.bind(b.orgId, pair.consoleOrgId, pair.consoleStoreId);
    assert.equal(taken.status, 409);
    assert.equal((await taken.json()).userErrors[0].code, "TAKEN");
    const conflict = await h.bind(a.orgId, pair.consoleOrgId, "store:2");
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).userErrors[0].code, "CONFLICT", "a shop's binding is never replaced silently");
    assert.equal((await h.admin.db.select().from(consoleBindings)).length, 1);

    await h.platform("POST", `/${b.orgId}/disable`, {});
    assert.equal((await h.bind(b.orgId, "org-other", "store")).status, 404, "a disabled shop cannot be bound");
  });

  test(`the exchange signs in through the database binding, and unbinding revokes only Console keys and never falls back (${mode})`, async (t) => {
    const consoleOrgId = "org-" + randomUUID();
    const h = await harness(t, mode);
    const a = await h.createShop();
    // A static configuration that names the pair (consoleOrgId, "store") for shop A: it signs in while the database has never bound the pair.
    const configured = [{ consoleOrgId, consoleStoreId: "store", shopOrgId: a.orgId }];
    assert.equal((await h.exchange(consoleOrgId, "store", configured)).status, 200, "an unbound pair falls back to the static configuration");
    const b = await h.createShop();
    assert.equal((await h.exchange(consoleOrgId, "unbound")).status, 403, "a pair neither the database nor the configuration names");

    assert.equal((await h.bind(a.orgId, consoleOrgId, "db-store")).status, 200);
    // Another pair that only the static configuration names for shop A: once the database binds A, the configuration no longer signs in to it.
    const envOnly = [{ consoleOrgId, consoleStoreId: "env-only", shopOrgId: a.orgId }];
    assert.equal((await h.exchange(consoleOrgId, "env-only", envOnly)).status, 403, "a shop the database binds takes no sign-in from the configuration");
    const signedIn = await h.exchange(consoleOrgId, "db-store");
    assert.equal(signedIn.status, 200, await signedIn.clone().text());
    const { key, principal } = await signedIn.json();
    assert.equal(principal.orgId, a.orgId, "no static configuration names this pair: the database binding does");
    const [minted] = await h.admin.db.select().from(govKeys).where(eq(govKeys.id, principal.id));
    assert.equal(minted.authSource, "console");
    assert.ok(await accessForKey(h.admin.db, a.orgId, key));
    assert.ok(await accessForKey(h.admin.db, a.orgId, a.staffKey));

    const unbound = await h.platform("DELETE", `/${a.orgId}/console-binding`);
    assert.equal(unbound.status, 200);
    assert.deepEqual(await unbound.json(), { orgId: a.orgId, unbound: true, revokedKeys: 2 });
    assert.equal(await accessForKey(h.admin.db, a.orgId, key), null, "the Console session ends at once");
    assert.ok(await accessForKey(h.admin.db, a.orgId, a.staffKey), "the shop's own staff key is untouched");
    assert.deepEqual(await h.events(a.orgId, "shop/console_unbind"), [{ orgId: a.orgId, consoleOrgId, consoleStoreId: "db-store", revokedKeys: 2 }]);
    assert.deepEqual(await (await h.platform("GET", `/${a.orgId}/console-binding`)).json(), { orgId: a.orgId, binding: null });
    assert.deepEqual(await (await h.platform("DELETE", `/${a.orgId}/console-binding`)).json(), { orgId: a.orgId, unbound: false, revokedKeys: 0 });
    assert.equal((await h.events(a.orgId, "shop/console_unbind")).length, 1);

    assert.equal((await h.exchange(consoleOrgId, "db-store")).status, 403, "a revoked binding is refused");
    assert.equal((await h.exchange(consoleOrgId, "env-only", envOnly)).status, 403, "unbinding ends Console sign-in through every pair");
    // The configured pair: bound in the database to shop A, then revoked. The configuration still names it for A, and is not consulted.
    assert.equal((await h.bind(a.orgId, consoleOrgId, "store")).status, 200);
    assert.equal((await h.platform("DELETE", `/${a.orgId}/console-binding`)).status, 200);
    assert.equal((await h.exchange(consoleOrgId, "store", configured)).status, 403, "a revoked binding never falls back to the static configuration");

    const moved = await h.bind(b.orgId, consoleOrgId, "db-store");
    assert.equal(moved.status, 409, "a revoked pair stays its shop's");
    assert.equal((await moved.json()).userErrors[0].code, "TAKEN");
    const rebound = await h.bind(a.orgId, consoleOrgId, "db-store");
    assert.deepEqual(await rebound.json(), { orgId: a.orgId, consoleOrgId, consoleStoreId: "db-store", changed: true });
    assert.equal((await h.exchange(consoleOrgId, "db-store")).status, 200, "the same shop can bind its pair again");
  });

  test(`disabling the shop revokes its Console keys and refuses the exchange (${mode})`, async (t) => {
    const h = await harness(t, mode);
    const a = await h.createShop();
    const consoleOrgId = "org-" + randomUUID();
    assert.equal((await h.bind(a.orgId, consoleOrgId, "store")).status, 200);
    const { key } = await (await h.exchange(consoleOrgId, "store")).json();
    assert.ok(await accessForKey(h.admin.db, a.orgId, key));

    assert.equal((await h.platform("POST", `/${a.orgId}/disable`, {})).status, 200);
    const [row] = await h.admin.db.select().from(govKeys).where(and(eq(govKeys.orgId, a.orgId), eq(govKeys.authSource, "console")));
    assert.ok(row.revokedAt, "the Console key is revoked with the shop");
    const staff = await h.admin.db.select().from(govKeys).where(and(eq(govKeys.orgId, a.orgId), eq(govKeys.display, "Shop owner")));
    assert.equal(staff[0].revokedAt, null, "the staff key is not");
    assert.equal((await h.exchange(consoleOrgId, "store")).status, 403);
    assert.equal((await h.admin.db.select().from(govKeys).where(eq(govKeys.orgId, a.orgId))).length, 2, "no key is minted for a disabled shop");
  });
  test(`an exchange through the static configuration waits for a concurrent bind of its pair to another shop, then mints nothing (${mode})`, async (t) => {
    const h = await harness(t, mode);
    const a = await h.createShop();
    const b = await h.createShop();
    const consoleOrgId = "org-" + randomUUID();
    const configured = [{ consoleOrgId, consoleStoreId: "store", shopOrgId: a.orgId }];
    let bound: Promise<Response> | Response | undefined;
    let exchanged: Promise<Response> | undefined;
    // Shop B's lock, held here, stops the bind of the pair to B after it took the pair's lock and before it commits. The exchange for shop A, which
    // the static configuration still names, saw no binding: its mint must wait for the bind, and then find the pair bound to B.
    await h.admin.db.transaction(async (tx) => {
      await lockConsoleShop(tx, b.orgId);
      bound = h.bind(b.orgId, consoleOrgId, "store");
      await blocked(h.admin, 1);
      exchanged = h.exchange(consoleOrgId, "store", configured);
      await blocked(h.admin, 2);
    });
    assert.equal((await bound!).status, 200);
    const refused = await exchanged!;
    assert.equal(refused.status, 403, await refused.clone().text());
    assert.deepEqual(await h.admin.db.select().from(govKeys).where(and(eq(govKeys.orgId, a.orgId), eq(govKeys.authSource, "console"))), []);
    assert.equal((await h.exchange(consoleOrgId, "store")).status, 200, "the pair now signs in to shop B");
  });

  test(`a bad static configuration does not refuse a pair the database binds (${mode})`, async (t) => {
    const h = await harness(t, mode);
    const a = await h.createShop();
    const consoleOrgId = "org-" + randomUUID();
    assert.equal((await h.bind(a.orgId, consoleOrgId, "store")).status, 200);
    const signedIn = await h.exchange(consoleOrgId, "store", "{not json");
    assert.equal(signedIn.status, 200, await signedIn.clone().text());
    assert.equal((await h.exchange(consoleOrgId, "unbound", "{not json")).status, 503, "a pair the database never bound needs the configuration");
  });

  test(`0849 marks no existing key: a staff key made with principalOf a Console key is never revoked by unbinding or disabling (${mode})`, async (t) => {
    const h = await harness(t, mode);
    const a = await h.createShop();
    const consoleOrgId = "org-" + randomUUID();
    const replay0849 = async () => {
      const client = await h.admin.pool.connect();
      try {
        await runMigrationFile(client, readFileSync(new URL("../../db/0849_console_store_bindings.sql", import.meta.url), "utf8"));
      } finally {
        client.release();
      }
    };
    const sources = async () => Object.fromEntries((await h.admin.db.select({ id: govKeys.id, authSource: govKeys.authSource }).from(govKeys)
      .where(eq(govKeys.orgId, a.orgId))).map(k => [k.id, k.authSource]));
    const row = async (id: string) => (await h.admin.db.select().from(govKeys).where(and(eq(govKeys.orgId, a.orgId), eq(govKeys.id, id))))[0];
    // A Console session minted through the exchange, and a short-lived staff key made with principalOf that session's key a moment later: it takes
    // the Console principal (a console-mint principalId) and sits beside an executed cm.session.console_exchange, as a pre-0849 staff key could.
    const session = async () => {
      const signedIn = await h.exchange(consoleOrgId, "store");
      assert.equal(signedIn.status, 200, await signedIn.clone().text());
      const { key, principal } = await signedIn.json() as { key: string; principal: { id: string } };
      const staff = await createKey(h.admin.db, { orgId: a.orgId, kind: "person", role: "staff", display: "Beside Console", principalOf: principal.id, expiresAt: new Date(Date.now() + 1_800_000) });
      const [consoleRow, staffRow] = [await row(principal.id), await row(staff.id)];
      assert.equal(consoleRow.authSource, "console");
      assert.equal(staffRow.principalId, consoleRow.principalId, "the staff key shares the Console principal");
      assert.equal(staffRow.authSource, null);
      return { consoleId: principal.id, consoleKey: key, staff };
    };

    assert.equal((await h.bind(a.orgId, consoleOrgId, "store")).status, 200);
    const first = await session();
    // A Console key an older binary minted before 0849: no auth_source. 0849 leaves it so; it expires on its own (the rollout gate).
    const legacy = await session();
    await h.admin.db.update(govKeys).set({ authSource: null }).where(and(eq(govKeys.orgId, a.orgId), eq(govKeys.id, legacy.consoleId)));
    const before = await sources();
    await replay0849();
    assert.deepEqual(await sources(), before, "0849 changes no key's auth_source");

    assert.deepEqual(await (await h.platform("DELETE", `/${a.orgId}/console-binding`)).json(), { orgId: a.orgId, unbound: true, revokedKeys: 1 });
    assert.equal(await accessForKey(h.admin.db, a.orgId, first.consoleKey), null, "the Console-minted key is revoked");
    for (const key of [first.staff.key, legacy.staff.key, legacy.consoleKey, a.staffKey]) assert.ok(await accessForKey(h.admin.db, a.orgId, key));
    for (const id of [first.staff.id, legacy.staff.id]) assert.deepEqual({ authSource: (await row(id)).authSource, revokedAt: (await row(id)).revokedAt }, { authSource: null, revokedAt: null });

    // Bound again, a new Console session and its principalOf staff key, 0849 replayed, then the shop disabled.
    assert.equal((await h.bind(a.orgId, consoleOrgId, "store")).status, 200);
    const second = await session();
    const rebound = await sources();
    await replay0849();
    assert.deepEqual(await sources(), rebound, "0849 changes no key's auth_source");
    assert.equal((await h.platform("POST", `/${a.orgId}/disable`, {})).status, 200);
    assert.ok((await row(second.consoleId)).revokedAt, "the Console-minted key is revoked with the shop");
    for (const id of [first.staff.id, legacy.staff.id, second.staff.id]) {
      const staff = await row(id);
      assert.deepEqual({ authSource: staff.authSource, revokedAt: staff.revokedAt }, { authSource: null, revokedAt: null }, "a principalOf staff key stays unmarked and unrevoked");
    }
  });
}
