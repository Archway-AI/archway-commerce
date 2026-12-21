// POST /media/upload and governance: the file is stored only once governance lets the upload run now, so an upload a person must approve, or that
// the shop's rules refuse, leaves nothing in storage. The stored URL names this server, never a host the caller claims in X-Forwarded-Host. The body
// is read up to a cap, and a storage failure is logged through the redacting logger.
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { Hono } from "hono";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { baseGovernance } from "../governance/base.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import type { MediaStoragePort, PutMediaInput } from "../storage/port.ts";
import { adminRoutes } from "./routes.ts";

const TOKEN = testKey("media-gov-token");
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
type Json = Record<string, any>;

describe("media upload and governance", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Hono;
  let puts: PutMediaInput[];
  const spy: MediaStoragePort = {
    kind: "memory",
    put: async (input) => {
      puts.push(input);
      return { key: `${input.orgId}/f.png`, url: `/media/${input.orgId}/f.png`, sizeBytes: input.bytes.byteLength, contentType: "image/png" };
    },
  };
  const mount = (storage: MediaStoragePort, runtime?: Parameters<typeof adminRoutes>[1]["runtime"]) => {
    const hono = new Hono();
    hono.onError((err, c) => { console.error(err); return c.json({ error: "Internal error" }, 500); });
    hono.route("/", adminRoutes(t.db, { mediaStorage: storage, runtime }));
    return hono;
  };
  const upload = async (headers: Record<string, string> = {}, body: BodyInit = JSON.stringify({ filename: "a.png", contentType: "image/png", dataBase64: PNG })) => {
    const res = await app.request(`http://admin.test/admin/v1/orgs/${shop.orgId}/media/upload`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers }, body, ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    } as RequestInit);
    return { status: res.status, json: (await res.json()) as Json };
  };
  const fileRows = async () => (await t.pool.query("select url from base.cm__files where org_id = $1", [shop.orgId])).rows as { url: string }[];

  before(async () => { t = await testDatabase("authfix1_mediagov"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db);
    await seedKey(t.db, shop.orgId, TOKEN);
    puts = [];
    app = mount(spy);
  });

  test("an upload that must wait for a person stores nothing", async () => {
    const res = await upload({ "x-archway-approval": "required" });
    assert.notEqual(res.status, 201, JSON.stringify(res.json));
    assert.equal(puts.length, 0);
    assert.deepEqual(await fileRows(), []);
  });

  test("an upload the shop's rules refuse is a 403 and stores nothing", async () => {
    await t.pool.query("insert into base.cm__gov_policy (org_id, rules) values ($1, $2)", [shop.orgId, JSON.stringify({ "cm.file.create": { level: 0 } })]);
    const res = await upload();
    assert.equal(res.status, 403, JSON.stringify(res.json));
    assert.equal(puts.length, 0);
  });

  test("an upload the shop's rules refuse leaves a denied receipt in the ledger", async () => {
    await t.pool.query("insert into base.cm__gov_policy (org_id, rules) values ($1, $2)", [shop.orgId, JSON.stringify({ "cm.file.create": { level: 0 } })]);
    const res = await upload();
    assert.equal(res.status, 403, JSON.stringify(res.json));
    const { rows } = await t.pool.query(
      "select mode, decision, request_id from base.cm__gov_receipts where org_id = $1 and action = 'cm.file.create' and event = 'denied'", [shop.orgId]);
    assert.deepEqual(rows, [{ mode: "standalone", decision: "deny", request_id: null }]);
    assert.equal(puts.length, 0);
  });

  test("an upload whose decider cannot be reached is a 503 and stores nothing", async () => {
    const unreachable = baseGovernance(t.db, { url: "http://127.0.0.1:1", key: "unused", timeoutMs: 500 });
    app = mount(spy, runtimeFor(t.db, unreachable, {}));
    const res = await upload();
    assert.equal(res.status, 503, JSON.stringify(res.json));
    assert.equal(puts.length, 0);
    assert.deepEqual(await fileRows(), []);
  });

  test("an upload the rules refuse after its file is stored deletes the file", async () => {
    const deleted: string[] = [];
    app = mount({
      ...spy,
      put: async (input) => {
        const stored = await spy.put(input);
        await t.pool.query("insert into base.cm__gov_policy (org_id, rules) values ($1, $2)", [shop.orgId, JSON.stringify({ "cm.file.create": { level: 0 } })]);
        return stored;
      },
      delete: async (key) => { deleted.push(key); },
    });
    const res = await upload();
    assert.equal(res.status, 403, JSON.stringify(res.json));
    assert.equal(puts.length, 1);
    assert.deepEqual(deleted, [`${shop.orgId}/f.png`]);
    assert.deepEqual(await fileRows(), []);
  });

  test("an upload that comes to need approval after its file is stored keeps the file for the approval", async () => {
    const deleted: string[] = [];
    const staff = testKey("media-gov-staff");
    await seedKey(t.db, shop.orgId, staff, "staff");
    app = mount({
      ...spy,
      put: async (input) => {
        const stored = await spy.put(input);
        await t.pool.query("insert into base.cm__gov_policy (org_id, rules) values ($1, $2)", [shop.orgId, JSON.stringify({ "cm.file.create": { level: 1 } })]);
        return stored;
      },
      delete: async (key) => { deleted.push(key); },
    });
    const res = await upload({ authorization: `Bearer ${staff}` });
    assert.equal(res.status, 202, JSON.stringify(res.json));
    assert.deepEqual(deleted, []);
  });

  test("the stored URL names the host the request reached, not X-Forwarded-Host", async () => {
    const res = await upload({ "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(new URL(res.json.url).host, "admin.test");
    assert.deepEqual((await fileRows()).map((r) => new URL(r.url).host), ["admin.test"]);
  });

  test("a body over the cap is refused with 413 while it is read, even without Content-Length", async () => {
    const chunk = new TextEncoder().encode("A".repeat(1 << 20));
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 0) controller.enqueue(new TextEncoder().encode('{"filename":"a.png","contentType":"image/png","dataBase64":"'));
        if (sent >= 48) { controller.enqueue(new TextEncoder().encode('"}')); controller.close(); return; }
        sent++;
        controller.enqueue(chunk);
      },
    });
    const res = await upload({}, stream);
    assert.equal(res.status, 413, JSON.stringify(res.json));
    assert.ok(sent < 48, `stopped reading after ${sent} MiB`);
    assert.equal(puts.length, 0);
  });

  describe("a storage failure", () => {
    const lines: string[] = [];
    let restore: () => void;
    const errors: unknown[][] = [];
    const original = console.error;
    beforeEach(() => {
      restore = setLogSink((line) => { lines.push(line); });
      console.error = (...args: unknown[]) => { errors.push(args); };
    });
    afterEach(() => { console.error = original; restore(); });

    test("is logged through the logger, not console.error", async () => {
      app = mount({ kind: "local", put: async () => { throw new Error("EROFS: read-only file system"); } });
      const res = await upload();
      assert.equal(res.status, 503);
      assert.deepEqual(errors, []);
      assert.ok(lines.some((l) => JSON.parse(l).event === "media.storage_failed"), lines.join("\n"));
    });
  });
});
