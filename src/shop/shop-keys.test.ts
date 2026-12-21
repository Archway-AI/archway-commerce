// Per-shop data encryption keys (db/0850) through the real routes: dark by default, provisioned and rotated by the platform, opened on every read
// path (settings, settings pages, checkout pages), bound to their shop, and destroyed only for a disabled shop, after which a restored copy of a
// secret they sealed no longer opens. Each test runs twice: with app code on the owner login, and on a NOSUPERUSER NOBYPASSRLS login under forced
// row-level security. Setup and assertions stay on the owner login.
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { readPageShop } from "../checkout/page-data.ts";
import { testDatabase } from "../checkout/test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { withTx } from "../db/client.ts";
import { outbox, shopKeys, shopSecretProposals, shopSecrets } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { applySecret } from "./admin.ts";
import { isDekKeyId, openSecret, sealSecret, UnreadableSecret, unwrapShopDek } from "./secrets.ts";
import { loadShopSettings } from "./settings.ts";
import { loadShopDeks, resealShopSecrets, rewrapShopDeks } from "./shop-keys.ts";

const platformKey = "cmplat_" + randomBytes(32).toString("base64url");
const saved = { key: process.env.ARCHWAY_SECRETS_KEY, flag: process.env.ARCHWAY_SHOP_DEK_ENABLED };
const logs: { event?: string }[] = [];
const restore = setLogSink((line) => logs.push(line as { event?: string }));
before(() => {
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  delete process.env.ARCHWAY_SHOP_DEK_ENABLED;
});
after(() => {
  restore();
  if (saved.key === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = saved.key;
  if (saved.flag === undefined) delete process.env.ARCHWAY_SHOP_DEK_ENABLED; else process.env.ARCHWAY_SHOP_DEK_ENABLED = saved.flag;
});

let databases = 0;
async function harness(t: TestContext, mode: "owner" | "restricted") {
  const tag = `shopkeys_${mode}_${databases++}`;
  let admin: Awaited<ReturnType<typeof testDatabase>>;
  let appDb: typeof admin.db;
  let appPool: typeof admin.pool;
  if (mode === "owner") {
    admin = await testDatabase(tag);
    t.after(() => admin.drop());
    appDb = admin.db;
    appPool = admin.pool;
  } else {
    const restricted = await restrictedTestDatabase(t, tag);
    admin = restricted.admin;
    appDb = restricted.app.db;
    appPool = restricted.app.pool;
  }
  const app = await createShopApp(appDb, { env: { ARCHWAY_PLATFORM_ADMIN_KEY: platformKey } }) as unknown as Hono;
  const send = (method: string, path: string, key: string, body?: unknown) => app.request(path, {
    method, headers: { authorization: "Bearer " + key, "content-type": "application/json", "idempotency-key": randomUUID() },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const platform = (method: string, path: string) => send(method, "/admin/v1/platform/shops" + path, platformKey, {});
  const createShop = async () => {
    const response = await send("POST", "/admin/v1/platform/shops", platformKey, { name: "Keyed shop", handle: "keys-" + randomUUID() });
    assert.equal(response.status, 201, await response.clone().text());
    const { orgId, staffKey } = await response.json() as { orgId: string; staffKey: string };
    const org = `/admin/v1/orgs/${orgId}`;
    return {
      orgId,
      setSecret: async (name: string, value: string) => {
        const response = await send("POST", org + "/settings/secrets", staffKey, { name, value });
        assert.equal(response.status, 200, await response.clone().text());
      },
      trySecret: async (name: string, value: string) => send("POST", org + "/settings/secrets", staffKey, { name, value }),
      get: async (path: string) => {
        const response = await send("GET", org + path, staffKey);
        assert.equal(response.status, 200, await response.clone().text());
        return await response.json() as { secrets: Record<string, boolean>; ignored: Record<string, string> };
      },
    };
  };
  const rotate = async (orgId: string) => {
    const response = await platform("POST", `/${orgId}/keys/rotate`);
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as Record<string, string>;
  };
  const sealed = async (orgId: string) => admin.db.select().from(shopSecrets).where(eq(shopSecrets.orgId, orgId));
  const keyOf = async (orgId: string, name: string) => (await sealed(orgId)).find((row) => row.name === name)!.keyId;
  return { admin, appDb, appPool, platform, createShop, rotate, sealed, keyOf };
}

/** Waits until a session of this test's database waits for a lock. */
async function blocked(pool: { query: (sql: string) => Promise<{ rows: { n: number }[] }> }) {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 20))) {
    const { rows: [{ n }] } = await pool.query(`select count(*)::int as n from pg_locks l
      join pg_stat_activity a on a.pid = l.pid where not l.granted and a.datname = current_database()`);
    if (n > 0) return;
  }
  assert.fail("expected a session waiting for a lock");
}

const unreadable = () => logs.filter((line) => line.event === "shop.secret_unreadable" || line.event === "shop.dek_unreadable").length;

for (const mode of ["owner", "restricted"] as const) {
  test(`rewrap keeps active and retired DEKs readable after removing the old KEK (${mode})`, async t => {
    const h = await harness(t, mode);
    const shop = await h.createShop();
    const { orgId } = shop;
    const old = process.env.ARCHWAY_SECRETS_KEY!;
    t.after(() => { process.env.ARCHWAY_SECRETS_KEY = old; });
    const next = randomBytes(32).toString("base64");
    process.env.ARCHWAY_SECRETS_KEY = JSON.stringify({ active: "old", keys: { old } });
    await h.rotate(orgId);
    await shop.setSecret("customer.secret", "first");
    await h.rotate(orgId);
    await shop.setSecret("email.resendApiKey", "second");
    process.env.ARCHWAY_SECRETS_KEY = JSON.stringify({ active: "next", keys: { old, next } });
    const run = () => withTx(h.appDb, tx => rewrapShopDeks(tx, orgId), { orgId });
    assert.deepEqual(await run(), { rewrappedCount: 2, skippedCount: 0, kekId: "next" });
    process.env.ARCHWAY_SECRETS_KEY = JSON.stringify({ active: "next", keys: { next } });
    assert.deepEqual(await run(), { rewrappedCount: 0, skippedCount: 2, kekId: "next" });
    const deks = await loadShopDeks(h.appDb, orgId);
    assert.deepEqual((await h.sealed(orgId)).map(row => openSecret(orgId, row, deks)).sort(), ["first", "second"]);
  });

  test(`reseal migrates legacy and retired secrets exactly once (${mode})`, async t => {
    const h = await harness(t, mode);
    const shop = await h.createShop();
    const { orgId } = shop;
    await shop.setSecret("customer.secret", "legacy");
    await h.rotate(orgId);
    await shop.setSecret("email.resendApiKey", "retired");
    const { keyId } = await h.rotate(orgId);
    await shop.setSecret("stripe.webhookSecret", "whsec_current");
    const run = () => withTx(h.appDb, tx => resealShopSecrets(tx, orgId), { orgId });
    assert.deepEqual(await run(), { resealedCount: 2, skippedCount: 1, keyId });
    const activeOnly = new Map([[keyId, (await loadShopDeks(h.appDb, orgId)).get(keyId)!]]);
    const rows = await h.sealed(orgId);
    assert.deepEqual(rows.map(row => openSecret(orgId, row, activeOnly)).sort(), ["legacy", "retired", "whsec_current"]);
    assert.deepEqual(await run(), { resealedCount: 0, skippedCount: 3, keyId });
    assert.deepEqual(await h.sealed(orgId), rows);
  });

  test(`dark by default: secrets stay sealed under the deployment key and no DEK is made (${mode})`, async (t) => {
    const h = await harness(t, mode);
    const shop = await h.createShop();
    await shop.setSecret("customer.secret", "legacy-value");
    assert.equal(isDekKeyId(await h.keyOf(shop.orgId, "customer.secret")), false);
    assert.deepEqual(await h.admin.db.select().from(shopKeys), []);
    assert.equal((await loadShopSettings(h.appDb, shop.orgId)).customer.secret, "legacy-value");
  });

  test(`rotation provisions a DEK; secrets of each key and of the deployment key all open on every read path (${mode})`, async (t) => {
    const h = await harness(t, mode);
    const shop = await h.createShop();
    await shop.setSecret("stripe.webhookSecret", "whsec_legacy");
    assert.equal((await h.platform("POST", `/${randomUUID()}/keys/rotate`)).status, 404);

    const v1 = await h.rotate(shop.orgId);
    assert.deepEqual(Object.keys(v1).sort(), ["kekId", "keyId", "orgId"], "ids only: never the key or its wrapping");
    assert.ok(isDekKeyId(v1.keyId));
    await shop.setSecret("customer.secret", "sealed-under-v1");
    assert.equal(await h.keyOf(shop.orgId, "customer.secret"), v1.keyId);

    const v2 = await h.rotate(shop.orgId);
    assert.notEqual(v2.keyId, v1.keyId);
    await shop.setSecret("email.resendApiKey", "re_sealed_under_v2");
    assert.equal(await h.keyOf(shop.orgId, "email.resendApiKey"), v2.keyId);
    const keys = await h.admin.db.select().from(shopKeys).where(eq(shopKeys.orgId, shop.orgId));
    assert.deepEqual(keys.map((k) => [k.keyId, k.active]).sort(), [[v1.keyId, false], [v2.keyId, true]].sort());
    assert.ok(keys.every((k) => k.kekId === v1.kekId && unwrapShopDek(shop.orgId, k).length === 32), "each key is stored wrapped under the deployment key");
    const events = await h.admin.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "shop/key_rotate")));
    assert.deepEqual(events.map((e) => e.payload), [v1, v2]);

    const before = unreadable();
    const settings = await loadShopSettings(h.appDb, shop.orgId);
    assert.equal(settings.customer.secret, "sealed-under-v1", "a secret of the retired key still opens");
    assert.equal(settings.email.resendApiKey, "re_sealed_under_v2");
    assert.equal(settings.stripe.webhookSecret, "whsec_legacy", "a secret of the deployment key opens beside them");
    const read = await shop.get("/settings");
    assert.deepEqual(read.ignored, {});
    assert.equal(read.secrets["customer.secret"], true);
    const page = await shop.get("/settings-pages/api-access");
    assert.equal(page.secrets["customer.secret"], true);
    assert.equal(page.ignored["customer.secret"], undefined);
    await (await readPageShop(h.appDb, shop.orgId)).policy();
    assert.equal(unreadable(), before, "no read path found a secret it could not open");

    // ARCHWAY_SHOP_DEK_ENABLED seals a shop without a DEK under a new one.
    const flagged = await h.createShop();
    process.env.ARCHWAY_SHOP_DEK_ENABLED = "true";
    try {
      await flagged.setSecret("customer.secret", "flagged");
    } finally {
      delete process.env.ARCHWAY_SHOP_DEK_ENABLED;
    }
    assert.ok(isDekKeyId(await h.keyOf(flagged.orgId, "customer.secret")));
    assert.equal((await loadShopSettings(h.appDb, flagged.orgId)).customer.secret, "flagged");
  });

  test(`a DEK and its ciphertext open only for their own shop (${mode})`, async (t) => {
    const h = await harness(t, mode);
    const a = await h.createShop();
    const b = await h.createShop();
    await h.rotate(a.orgId);
    await h.rotate(b.orgId);
    await a.setSecret("customer.secret", "shop-a-secret");
    await b.setSecret("customer.secret", "shop-b-secret");
    const [fromA] = (await h.sealed(a.orgId)).filter((row) => row.name === "customer.secret");

    // A's sealed row copied over B's: B's keys do not open it, and B's read treats it as unset.
    await h.admin.db.update(shopSecrets).set({ keyId: fromA.keyId, ciphertext: fromA.ciphertext })
      .where(and(eq(shopSecrets.orgId, b.orgId), eq(shopSecrets.name, "customer.secret")));
    assert.throws(() => openSecret(b.orgId, fromA, undefined), UnreadableSecret);
    assert.equal((await loadShopSettings(h.appDb, b.orgId)).customer.secret, undefined);
    // A's wrapped key copied into B's rows: it is bound to A, so it does not unwrap for B and B's reads skip it.
    const [keyA] = await h.admin.db.select().from(shopKeys).where(and(eq(shopKeys.orgId, a.orgId), eq(shopKeys.active, true)));
    await h.admin.db.insert(shopKeys).values({ ...keyA, orgId: b.orgId, active: false });
    assert.throws(() => unwrapShopDek(b.orgId, keyA), UnreadableSecret);
    const deksB = await loadShopDeks(h.appDb, b.orgId);
    assert.equal(deksB.has(keyA.keyId), false);
    assert.throws(() => openSecret(b.orgId, fromA, deksB), UnreadableSecret);
    assert.equal(openSecret(a.orgId, fromA, await loadShopDeks(h.appDb, a.orgId)), "shop-a-secret");
  });

  test(`destroying keys needs a disabled shop, and crypto-shreds every secret they sealed (${mode})`, async (t) => {
    const h = await harness(t, mode);
    const shop = await h.createShop();
    await shop.setSecret("stripe.webhookSecret", "whsec_before_deks");
    await h.rotate(shop.orgId);
    await shop.setSecret("customer.secret", "shred-me-v1");
    await h.rotate(shop.orgId);
    await shop.setSecret("email.resendApiKey", "re_shred_me_v2");
    const backup = await h.sealed(shop.orgId);

    assert.equal((await h.platform("POST", `/${randomUUID()}/keys/destroy`)).status, 404);
    const refused = await h.platform("POST", `/${shop.orgId}/keys/destroy`);
    assert.equal(refused.status, 409);
    assert.equal((await refused.json()).error, "Shop must be disabled before destroying encryption keys");
    assert.equal((await h.sealed(shop.orgId)).length, 3, "an active shop keeps its keys and secrets");

    assert.equal((await h.platform("POST", `/${shop.orgId}/disable`)).status, 200);
    const destroyed = await h.platform("POST", `/${shop.orgId}/keys/destroy`);
    assert.equal(destroyed.status, 200);
    assert.deepEqual(await destroyed.json(), { orgId: shop.orgId, destroyedCount: 2 });
    const tombstones = await h.admin.db.select().from(shopKeys).where(eq(shopKeys.orgId, shop.orgId));
    assert.equal(tombstones.length, 2, "destroyed keys stay as tombstones");
    assert.ok(tombstones.every((k) => k.wrappedDek === "" && !k.active && k.destroyedAt));
    assert.deepEqual(await h.sealed(shop.orgId), []);
    const events = await h.admin.db.select().from(outbox).where(and(eq(outbox.orgId, shop.orgId), eq(outbox.topic, "shop/keys_destroy")));
    assert.deepEqual(events.map((e) => e.payload), [{ orgId: shop.orgId, destroyedCount: 2 }]);
    assert.deepEqual(await (await h.platform("POST", `/${shop.orgId}/keys/destroy`)).json(), { orgId: shop.orgId, destroyedCount: 0 });

    // A table-level restore of the sealed rows, read against the current (destroyed) cm__shop_keys: every secret a DEK sealed stays unreadable. A secret sealed under the deployment key before the shop
    // had a DEK is not covered by crypto-shredding: destroying keys deleted its row, and only that deletion removes it.
    await h.admin.db.insert(shopSecrets).values(backup);
    const deks = await loadShopDeks(h.appDb, shop.orgId);
    assert.equal(deks.size, 0);
    for (const row of backup) {
      if (isDekKeyId(row.keyId)) assert.throws(() => openSecret(shop.orgId, row, deks), UnreadableSecret, row.name);
      else assert.equal(openSecret(shop.orgId, row, deks), "whsec_before_deks");
    }
    assert.throws(() => unwrapShopDek(shop.orgId, tombstones[0]), UnreadableSecret);

    if (mode === "restricted") {
      // Serving logins cannot delete a tombstone (db/activation/grant_app_role.sql).
      await assert.rejects(h.appPool.query("delete from base.cm__shop_keys"), { code: "42501" });
      await assert.rejects(h.appPool.query("delete from base.cm__console_bindings"), { code: "42501" });
    }
  });

  test(`a disabled shop takes no secret: proposing and applying refuse, after the disable or overlapping it, and make no DEK (${mode})`, async (t) => {
    const h = await harness(t, mode);
    const state = async (orgId: string) => ({
      keys: (await h.admin.db.select().from(shopKeys).where(eq(shopKeys.orgId, orgId))).length,
      proposals: (await h.admin.db.select().from(shopSecretProposals).where(eq(shopSecretProposals.orgId, orgId))).length,
      secrets: (await h.sealed(orgId)).length,
    });
    // Disables the shop in a transaction of its own that commits only once `during` is waiting on the shop's row.
    const disableAround = async <T>(orgId: string, during: () => Promise<T>): Promise<T> => {
      const client = await h.admin.pool.connect();
      try {
        await client.query("begin");
        await client.query("update base.cm__shops set disabled_at = clock_timestamp() where org_id = $1", [orgId]);
        const pending = Promise.resolve(during());
        pending.catch(() => {});
        await blocked(h.admin.pool);
        await client.query("commit");
        return pending;
      } finally {
        client.release();
      }
    };
    const apply = (orgId: string, ref: string) => withTx(h.appDb, (tx) => applySecret(tx, orgId, { name: "customer.secret", ref }), { orgId });
    const propose = async (orgId: string) => {
      const sealed = sealSecret(orgId, "customer.secret", "pending-value", randomUUID());
      await h.admin.db.insert(shopSecretProposals).values({ orgId, ...sealed });
      return sealed.ref;
    };
    process.env.ARCHWAY_SHOP_DEK_ENABLED = "true";
    t.after(() => { delete process.env.ARCHWAY_SHOP_DEK_ENABLED; });

    // Proposing while the disable commits: the proposal waits on the shop's row, then sees the shop disabled.
    const racing = await h.createShop();
    const raced = await disableAround(racing.orgId, () => racing.trySecret("customer.secret", "racing-value"));
    assert.equal(raced.status, 409, await raced.clone().text());
    assert.equal((await raced.json()).error, "Shop is disabled");
    assert.deepEqual(await state(racing.orgId), { keys: 0, proposals: 0, secrets: 0 }, "no DEK, proposal or secret");
    assert.equal((await racing.trySecret("customer.secret", "after")).status, 404, "after the disable, the shop's staff are refused outright");
    assert.deepEqual(await state(racing.orgId), { keys: 0, proposals: 0, secrets: 0 });

    // Applying a proposal made before the disable, while it commits and after it.
    const applying = await h.createShop();
    const ref = await propose(applying.orgId);
    await assert.rejects(disableAround(applying.orgId, () => apply(applying.orgId, ref)), { status: 409, message: "Shop is disabled" });
    await assert.rejects(apply(applying.orgId, ref), { status: 409, message: "Shop is disabled" });
    assert.deepEqual(await state(applying.orgId), { keys: 0, proposals: 1, secrets: 0 }, "the proposal is never stored as the shop's secret");

    // A shop whose keys were destroyed gets no fresh DEK: its tombstones stay the only keys.
    const shredded = await h.createShop();
    await shredded.setSecret("customer.secret", "before");
    assert.equal((await h.platform("POST", `/${shredded.orgId}/disable`)).status, 200);
    assert.equal((await h.platform("POST", `/${shredded.orgId}/keys/destroy`)).status, 200);
    assert.equal((await shredded.trySecret("customer.secret", "after-destroy")).status, 404);
    await assert.rejects(apply(shredded.orgId, await propose(shredded.orgId)), { status: 409 });
    const keys = await h.admin.db.select().from(shopKeys).where(eq(shopKeys.orgId, shredded.orgId));
    assert.ok(keys.length === 1 && keys[0].destroyedAt, "only the destroyed key");
    assert.deepEqual((await state(shredded.orgId)).secrets, 0);
  });
}

test("sealSecret and openSecret keep their format for the deployment key", () => {
  const sealedValue = sealSecret("00000000-0000-8000-8000-0000000000aa", "customer.secret", "unchanged", "idem");
  assert.equal(isDekKeyId(sealedValue.keyId), false);
  assert.equal(openSecret("00000000-0000-8000-8000-0000000000aa", sealedValue), "unchanged");
  assert.throws(() => openSecret("00000000-0000-8000-8000-0000000000ab", sealedValue), UnreadableSecret);
});

test("a secret sealed before shop keys existed still opens", () => {
  // Sealed by the pre-DEK sealSecret under a fixed test-only keyring; pins the stored format, not just a round trip.
  const vector = {
    name: "customer.secret",
    keyId: "vec1",
    ciphertext: "051X+b9/7ygLN0RC0lwvGu6RqKa8i7hp4QnDiYvXFvrLsdk5gkT6YZLfnv4hQjnNyH7x",
  };
  const previous = process.env.ARCHWAY_SECRETS_KEY;
  process.env.ARCHWAY_SECRETS_KEY = JSON.stringify({ active: "vec1", keys: { vec1: Buffer.alloc(32, 7).toString("base64") } });
  try {
    assert.equal(openSecret("00000000-0000-8000-8000-0000000000aa", vector), "legacy-vector-plaintext");
  } finally {
    process.env.ARCHWAY_SECRETS_KEY = previous;
  }
});

test("rotation CLI checks its scope, rolls back dry runs and skips disabled shops", async t => {
  const h = await harness(t, "owner");
  const run = (...args: string[]) => spawnSync(process.execPath, ["scripts/rotate-shop-keys.ts", ...args], {
    env: { ...process.env, DATABASE_URL: h.admin.url }, encoding: "utf8",
  });
  const empty = run("--all");
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /Found 0 enabled shops/);
  assert.match(empty.stderr, /database role.*RLS/);
  const shop = await h.createShop(), other = await h.createShop(), disabled = await h.createShop();
  await shop.setSecret("customer.secret", "private-marker");
  await other.setSecret("customer.secret", "other");
  assert.equal((await h.platform("POST", `/${disabled.orgId}/disable`)).status, 200);
  assert.notEqual(run("--all", "--org", shop.orgId).status, 0);
  const original = process.env.ARCHWAY_SECRETS_KEY!;
  try {
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    const failed = run("--org", shop.orgId);
    assert.equal(failed.status, 1);
    assert.ok(!failed.stderr.includes("private-marker"));
    assert.deepEqual(await h.admin.db.select().from(shopKeys), [], "failed resealing rolls back provisioning");
  } finally {
    process.env.ARCHWAY_SECRETS_KEY = original;
  }
  const dry = run("--all", "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stderr, /Found 2 enabled shops/);
  assert.ok(!dry.stdout.includes("private-marker"));
  assert.deepEqual(await h.admin.db.select().from(shopKeys), []);
  assert.equal(run("--org", shop.orgId).status, 0);
  assert.ok(isDekKeyId(await h.keyOf(shop.orgId, "customer.secret")));
  assert.ok(!isDekKeyId(await h.keyOf(other.orgId, "customer.secret")));
  assert.equal(run("--all").status, 0);
  assert.ok(isDekKeyId(await h.keyOf(other.orgId, "customer.secret")));
  assert.equal((await h.admin.db.select().from(shopKeys)).length, 2);
});
