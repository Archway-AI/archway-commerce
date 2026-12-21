// Packages (db/0831): the box checkout packs a cart into for live rates when its items are not all measured. Input, the REST routes and their
// governed actions, the one default package, versions, and tenant isolation under forced RLS.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { sql } from "drizzle-orm";
import { withTx } from "../db/client.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { seedShop } from "../checkout/test-support.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { Json, OrderWorld } from "../orders/test-support.ts";
import { createPackage, deletePackage, getPackage, listPackages, packageInput, updatePackage } from "./packages.ts";

describe("input", () => {
  test("a package needs a name and three sides on create (1 to 5000 mm); kind, empty weight and default are checked", () => {
    assert.deepEqual(packageInput({ name: "Box", lengthMm: 300, widthMm: 200, heightMm: 100 }, true), { name: "Box", lengthMm: 300, widthMm: 200, heightMm: 100 });
    assert.deepEqual(packageInput({ name: "Mailer", kind: "envelope", lengthMm: 300, widthMm: 200, heightMm: 5, emptyWeightGrams: 0, isDefault: true }, true),
      { name: "Mailer", kind: "envelope", lengthMm: 300, widthMm: 200, heightMm: 5, emptyWeightGrams: 0, isDefault: true });
    assert.throws(() => packageInput({ name: "Box", lengthMm: 300, widthMm: 200 }, true), /heightMm/);
    assert.throws(() => packageInput({ lengthMm: 1, widthMm: 1, heightMm: 1 }, true), /name/);
    for (const side of [0, 5001, 2.5, "10", null]) assert.throws(() => packageInput({ name: "Box", lengthMm: side, widthMm: 1, heightMm: 1 }, true), /lengthMm/, String(side));
    assert.throws(() => packageInput({ name: "Box", lengthMm: 1, widthMm: 1, heightMm: 1, kind: "crate" }, true), /kind must be one of box, envelope, soft_package/);
    for (const w of [-1, 100_001, 1.5]) assert.throws(() => packageInput({ name: "Box", lengthMm: 1, widthMm: 1, heightMm: 1, emptyWeightGrams: w }, true), /emptyWeightGrams/);
    assert.deepEqual(packageInput({ heightMm: 50 }, false), { heightMm: 50 });
    assert.throws(() => packageInput({}, false), /give name/);
  });
});

describe("packages through the admin API", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("ship_packages"); });
  after(async () => { await w.done(); });
  const refused = async (method: string, path: string, body: unknown, status: number, message?: RegExp) => {
    const res = await w.admin(method, path, body);
    assert.equal(res.status, status, JSON.stringify(res.json));
    if (message) assert.match(JSON.stringify(res.json), message);
  };

  let box: Json;
  let mailer: Json;
  test("create, list (default first) and read; a taken name is a 409", async () => {
    box = (await w.ok("POST", "/packages", { name: "Box", lengthMm: 300, widthMm: 200, heightMm: 100, emptyWeightGrams: 150, isDefault: true }, 201)).package;
    assert.deepEqual([box.kind, box.isDefault, box.emptyWeightGrams, box.version], ["box", true, 150, 1]);
    mailer = (await w.ok("POST", "/packages", { name: "Mailer", kind: "soft_package", lengthMm: 350, widthMm: 250, heightMm: 20 }, 201)).package;
    assert.deepEqual([mailer.kind, mailer.isDefault, mailer.emptyWeightGrams], ["soft_package", false, 0]);
    await refused("POST", "/packages", { name: "Box", lengthMm: 1, widthMm: 1, heightMm: 1 }, 409, /already exists/);
    await refused("POST", "/packages", { name: "Bad", lengthMm: 0, widthMm: 1, heightMm: 1 }, 400, /lengthMm/);
    assert.deepEqual((await w.ok("GET", "/packages", undefined)).packages.map((p: Json) => [p.name, p.isDefault]), [["Box", true], ["Mailer", false]]);
    assert.equal((await w.ok("GET", `/packages/${mailer.id}`, undefined)).package.name, "Mailer");
    await refused("GET", `/packages/${randomUUID()}`, undefined, 404);
  });

  test("a new default takes the mark from the old one, in one write; updates take the version", async () => {
    await refused("PATCH", `/packages/${mailer.id}`, { expectedVersion: 7, isDefault: true }, 409, /Version conflict/);
    const swapped = (await w.ok("PATCH", `/packages/${mailer.id}`, { expectedVersion: 1, isDefault: true })).package;
    assert.deepEqual([swapped.isDefault, swapped.version], [true, 2]);
    const old = (await w.ok("GET", `/packages/${box.id}`, undefined)).package;
    assert.deepEqual([old.isDefault, old.version], [false, 2]);
    // A create that is the default also takes the mark.
    const crate = (await w.ok("POST", "/packages", { name: "Large box", lengthMm: 600, widthMm: 400, heightMm: 400, isDefault: true }, 201)).package;
    assert.deepEqual((await w.ok("GET", "/packages", undefined)).packages.filter((p: Json) => p.isDefault).map((p: Json) => p.id), [crate.id]);
    await refused("PATCH", `/packages/${box.id}`, { name: "Mailer" }, 409, /already exists/);
    const resized = (await w.ok("PATCH", `/packages/${box.id}`, { heightMm: 120, kind: "envelope" })).package;
    assert.deepEqual([resized.heightMm, resized.kind, resized.version], [120, "envelope", 3]);
  });

  test("delete takes the version; an unknown package is a 404", async () => {
    await refused("DELETE", `/packages/${box.id}`, { expectedVersion: 1 }, 409);
    assert.deepEqual(await w.ok("DELETE", `/packages/${box.id}`, { expectedVersion: 3 }), { deletedId: box.id });
    await refused("DELETE", `/packages/${box.id}`, {}, 404);
    assert.ok(!(await w.ok("GET", "/packages", undefined)).packages.some((p: Json) => p.id === box.id));
  });
});

test("forced RLS: a shop bound as itself never sees, changes or removes another shop's packages", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "ship_packages_rls");
  const [a, b] = [randomUUID(), randomUUID()];
  await seedShop(admin.db, { orgId: a });
  await seedShop(admin.db, { orgId: b });
  const now = new Date();
  const theirs = await withTx(admin.db, (tx) => createPackage(tx, a, { name: "Box", lengthMm: 300, widthMm: 200, heightMm: 100, isDefault: true }, now), { orgId: a });

  await withTx(app.db, async (tx) => {
    assert.deepEqual((await listPackages(tx, b)).packages, []);
    await assert.rejects(getPackage(tx, b, theirs.package.id), { status: 404 });
    assert.equal((await tx.execute(sql`update base.cm__packages set is_default = false where org_id = ${a}`)).rowCount, 0);
  }, { orgId: b });
  await withTx(app.db, (tx) => assert.rejects(updatePackage(tx, b, theirs.package.id, null, { name: "Stolen" }, now), { status: 404 }), { orgId: b });
  await withTx(app.db, (tx) => assert.rejects(deletePackage(tx, b, theirs.package.id, null), { status: 404 }), { orgId: b });
  // B's own default leaves A's default alone: one default per shop.
  const mine = await withTx(app.db, (tx) => createPackage(tx, b, { name: "Box", lengthMm: 10, widthMm: 10, heightMm: 10, isDefault: true }, now), { orgId: b });
  assert.equal(mine.package.isDefault, true);
  const rows = (await admin.pool.query("select org_id, is_default from base.cm__packages order by org_id")).rows;
  assert.deepEqual(rows.map((r) => r.is_default), [true, true]);
});
