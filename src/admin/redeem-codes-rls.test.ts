// Two shops in one database, the app on a NOSUPERUSER NOBYPASSRLS login with db/activation/tenant_rls.sql applied: shop B cannot list, search,
// export, add to or delete shop A's redeem codes, through the admin routes or by naming A's org to the code itself. Setup and checks run as admin.
import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { runActivation } from "../db/app-role-grant.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { assertRestricted, restrictedTestDatabase } from "../db/rls-test-support.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { createApp } from "../server.ts";
import { adminDepsFromEnv } from "./routes.ts";
import { addRedeemCodes, deleteRedeemCodes, listRedeemCodes, redeemCodeRows } from "./redeem-codes.ts";

const KEY_A = testKey("redeem-rls-shop-a");
const KEY_B = testKey("redeem-rls-shop-b");
// More than one page of the export's reads (1000 rows), so every page is read under the request's org.
const SEEDED = 1_100;

test("forced RLS keeps one shop's redeem codes from another shop in the same database", async (t) => {
  const { admin, app, role } = await restrictedTestDatabase(t, "redeem_rls");
  await runActivation(admin.url, "tenant_rls.sql");
  const [a, b] = [randomUUID(), randomUUID()];
  await seedShop(admin.db, { orgId: a });
  await seedShop(admin.db, { orgId: b });
  await seedKey(admin.db, a, KEY_A);
  await seedKey(admin.db, b, KEY_B);
  const server = await createApp(app.db, undefined, { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}), hydrogen: { orgId: a } });
  const call = async (key: string, orgId: string, method: string, path: string, body?: unknown) => {
    const res = await server.request(`/admin/v1/orgs/${orgId}${path}`, {
      method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  };
  const json = async (key: string, orgId: string, method: string, path: string, body?: unknown, status = 200) => {
    const res = await call(key, orgId, method, path, body);
    assert.equal(res.status, status, res.text);
    return JSON.parse(res.text);
  };
  const discountOf = async (orgId: string, code: string) =>
    (await admin.pool.query<{ id: string }>("select id from base.cm__discount_codes where org_id = $1 and code = $2", [orgId, code])).rows[0].id;
  const codesOf = async (orgId: string) =>
    (await admin.pool.query<{ code: string }>("select code from base.cm__discount_redeem_codes where org_id = $1 order by id", [orgId])).rows.map((r) => r.code);
  const outboxOf = async (orgId: string) =>
    (await admin.pool.query<{ topic: string }>("select topic from base.cm__outbox where org_id = $1 and topic like 'discounts/redeemcode_%' order by id", [orgId])).rows.map((r) => r.topic);

  await assertRestricted(app.pool, role);

  // Each shop makes a code discount through its own key; A adds codes through the route and many more directly.
  await json(KEY_A, a, "POST", "/discounts", { kind: "percentage", code: "ALPHA", title: "Alpha", percentOff: 10 }, 201);
  await json(KEY_B, b, "POST", "/discounts", { kind: "percentage", code: "BETA", title: "Beta", percentOff: 10 }, 201);
  const discountA = await discountOf(a, "ALPHA");
  const discountB = await discountOf(b, "BETA");
  assert.equal((await json(KEY_A, a, "POST", `/discounts/${discountA}/redeem-codes`, { codes: ["a-secret-1", "a-secret-2"] }, 201)).importedCount, 2);
  const seeded = Array.from({ length: SEEDED }, (_, i) => ({ id: randomUUIDv7(), code: `A-BULK-${String(i).padStart(5, "0")}` })).sort((x, y) => x.id.localeCompare(y.id));
  await admin.pool.query(
    "insert into base.cm__discount_redeem_codes (org_id, id, discount_id, code) select $1, unnest($2::uuid[]), $3, unnest($4::text[])",
    [a, seeded.map((r) => r.id), discountA, seeded.map((r) => r.code)],
  );
  assert.equal((await json(KEY_B, b, "POST", `/discounts/${discountB}/redeem-codes`, { codes: ["b-own-1"] }, 201)).importedCount, 1);
  assert.deepEqual((await app.pool.query("select id from base.cm__discount_redeem_codes")).rows, []);
  const codesA = await codesOf(a);
  const idsA = (await admin.pool.query<{ id: string }>("select id from base.cm__discount_redeem_codes where org_id = $1 and code like 'A-SECRET-%'", [a])).rows.map((r) => r.id);
  const eventsA = await outboxOf(a);
  assert.deepEqual(eventsA, ["discounts/redeemcode_added", "discounts/redeemcode_added"]);
  assert.deepEqual(await outboxOf(b), ["discounts/redeemcode_added"]);

  // A, through its own routes on the restricted login, lists, searches and exports every code (every export page included).
  const listA = await json(KEY_A, a, "GET", `/discounts/${discountA}/redeem-codes?limit=5`);
  assert.equal(listA.totalCount, 1 + 2 + SEEDED);
  assert.deepEqual(listA.codes.map((c: { code: string }) => c.code), ["A-SECRET-1", "A-SECRET-2", ...seeded.slice(0, 3).map((r) => r.code)]);
  assert.equal((await json(KEY_A, a, "GET", `/discounts/${discountA}/redeem-codes?search=secret`)).matchCount, 2);
  const exportA = await call(KEY_A, a, "GET", `/discounts/${discountA}/redeem-codes/export.csv`);
  assert.equal(exportA.status, 200);
  const lines = exportA.text.trim().split("\r\n");
  assert.equal(lines.length, 1 + 1 + 2 + SEEDED, "the header, the first code and every added code");
  assert.equal(lines.at(-1)?.split(",")[0], seeded.at(-1)?.code);

  // B, with its own key on its own org, names A's discount: not found on every route, and nothing of A's changes.
  const refusedB = [
    await call(KEY_B, b, "GET", `/discounts/${discountA}/redeem-codes`),
    await call(KEY_B, b, "GET", `/discounts/${discountA}/redeem-codes?search=secret`),
    await call(KEY_B, b, "GET", `/discounts/${discountA}/redeem-codes/export.csv`),
    await call(KEY_B, b, "POST", `/discounts/${discountA}/redeem-codes`, { codes: ["b-smuggled"] }),
    await call(KEY_B, b, "POST", `/discounts/${discountA}/redeem-codes/delete`, { ids: idsA }),
    await call(KEY_B, b, "POST", `/discounts/${discountB}/redeem-codes/delete`, { ids: idsA }),
  ];
  assert.deepEqual(refusedB.map((r) => r.status), [404, 404, 404, 404, 404, 404], JSON.stringify(refusedB));
  for (const r of refusedB) assert.doesNotMatch(r.text, /A-SECRET|A-BULK/);
  // B's key on A's org is refused before any route runs.
  const crossOrg = [
    await call(KEY_B, a, "GET", `/discounts/${discountA}/redeem-codes`),
    await call(KEY_B, a, "GET", `/discounts/${discountA}/redeem-codes/export.csv`),
    await call(KEY_B, a, "POST", `/discounts/${discountA}/redeem-codes`, { codes: ["b-smuggled"] }),
    await call(KEY_B, a, "POST", `/discounts/${discountA}/redeem-codes/delete`, { ids: idsA }),
  ];
  assert.deepEqual(crossOrg.map((r) => r.status), [401, 401, 401, 401]);
  // B's own discount still lists only its own code.
  const listB = await json(KEY_B, b, "GET", `/discounts/${discountB}/redeem-codes`);
  assert.deepEqual(listB.codes.map((c: { code: string }) => c.code), ["B-OWN-1"]);
  assert.equal(listB.totalCount, 2);

  // The policy, not only the org filter in the code: bound as B, the functions handed A's org still see nothing of A's.
  await withOrg(b, async () => {
    await assert.rejects(listRedeemCodes(app.db, a, discountA, { limit: 50 }), { status: 404 });
    await assert.rejects(listRedeemCodes(app.db, a, discountA, { limit: 50, search: "SECRET" }), { status: 404 });
    await assert.rejects(redeemCodeRows(app.db, a, discountA).next(), { status: 404 });
  });
  await assert.rejects(withTx(app.db, (tx) => addRedeemCodes(tx, a, discountA, ["B-SMUGGLED"]), { orgId: b }), { status: 404 });
  await assert.rejects(withTx(app.db, (tx) => deleteRedeemCodes(tx, a, discountA, idsA), { orgId: b }), { status: 404 });
  await withTx(app.db, async (tx) => {
    assert.deepEqual((await tx.execute(sql`select id from base.cm__discount_redeem_codes where org_id = ${a}`)).rows, []);
    assert.equal((await tx.execute(sql`delete from base.cm__discount_redeem_codes where org_id = ${a}`)).rowCount, 0);
    assert.equal((await tx.execute(sql`update base.cm__discount_redeem_codes set used_count = 99 where org_id = ${a}`)).rowCount, 0);
  }, { orgId: b });
  // A row written for A while B is bound is refused by the policy.
  await assert.rejects(withTx(app.db, (tx) => tx.execute(sql`
    insert into base.cm__discount_redeem_codes (org_id, id, discount_id, code) values (${a}, ${randomUUIDv7()}, ${discountA}, 'B-SMUGGLED')`), { orgId: b }));

  assert.deepEqual(await codesOf(a), codesA);
  assert.equal((await admin.pool.query("select 1 from base.cm__discount_redeem_codes where org_id = $1 and used_count <> 0", [a])).rowCount, 0);
  assert.deepEqual(await outboxOf(a), eventsA);
  assert.deepEqual(await codesOf(b), ["B-OWN-1"]);
  assert.deepEqual(await outboxOf(b), ["discounts/redeemcode_added"]);
});
