// Settings stubs replaced (db/0897): the owner-only billing read, the agentic controls (ACP switch and per-order cap, on ACP and UCP), and store backups
// (snapshot, manifest digest, signed download: valid 200, forged 403, expired 410; schedule CRUD, retention, tenant isolation).
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { agentHarness } from "../checkout/agent-harness.ts";
import type { Json } from "../checkout/agent-harness.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Db } from "../db/client.ts";
import { backupSnapshots, backupSchedules, shopSettingsRows, shippingAccounts } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { agentAllowance, overAllowance } from "../checkout/agent-allowance.ts";
import { backupDownloadUrl, completeSnapshot, readSnapshotBytes, runDueBackups, unbundle } from "../ops/backups.ts";
import { EXCLUDED_TABLES } from "../ops/tenant-export.ts";
import { createApp } from "../server.ts";
import { memoryStorage } from "../storage/memory.ts";
import type { MediaStoragePort } from "../storage/port.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";

const SECRET = "backup-signing-secret-0123456789-abcdef";
const PUBLIC_URL = "http://archway.test";

const setSettings = async (h: { t: { db: Db }; shop: { orgId: string } }, values: Record<string, string>) => {
  await h.t.db.insert(shopSettingsRows).values({ orgId: h.shop.orgId, settings: values }).onConflictDoUpdate({ target: shopSettingsRows.orgId, set: { settings: values } });
};

describe("owner-only billing read", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  let owner: string, staff: string, strangerOwner: string;
  before(async () => {
    h = await agentHarness("billing1");
    owner = (await createKey(h.t.db, { orgId: h.shop.orgId, kind: "person", role: "owner", display: "Owner" })).key;
    staff = (await createKey(h.t.db, { orgId: h.shop.orgId, kind: "person", role: "staff", display: "Staff" })).key;
    const other = await seedShop(h.t.db);
    strangerOwner = (await createKey(h.t.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other owner" })).key;
    await h.t.db.insert(shippingAccounts).values({ orgId: h.shop.orgId, provider: "easypost_managed", externalAccountId: "ea_1", mode: "test", billingMode: "platform_consolidated", markupBps: 250 });
  });
  after(async () => { await h.close(); });
  const get = (key: string, orgId = h.shop.orgId) => h.app.request(`/admin/v1/orgs/${orgId}/billing`, { headers: { authorization: `Bearer ${key}` } });

  test("an owner reads usage, the managed shipping account, Stripe fees and platform apps from the shop's own records", async () => {
    const res = await get(owner);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Json;
    assert.equal(body.schema, "archway.commerce.billing.v1");
    assert.deepEqual(Object.keys(body.usage).sort(), ["allTime", "last30Days", "window"]);
    assert.equal(body.usage.allTime.orders.count, 0);
    assert.deepEqual(body.shipping.account, { billingMode: "platform_consolidated", markupBps: 250, status: "active", mode: "test", walletFunded: false, walletMethodPriority: null });
    assert.deepEqual(body.shipping.labels, { labelCount: 0, voidedCount: 0, carrierCostMinor: {}, platformFeeMinor: {}, billedMinor: {} });
    assert.deepEqual(body.processingFees, { provider: "stripe", byCurrency: [] });
    assert.deepEqual(body.platformApps, []);
  });

  test("staff and another shop's owner get 403; no key gets 401", async () => {
    assert.equal((await get(staff)).status, 403);
    assert.ok([401, 403].includes((await get(strangerOwner)).status), "another shop's key is refused");
    assert.equal((await h.app.request(`/admin/v1/orgs/${h.shop.orgId}/billing`)).status, 401);
  });
});

describe("agentic controls", () => {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  before(async () => { h = await agentHarness("agentic1"); });
  after(async () => { await h.close(); });

  test("agentic.acpEnabled=false answers every ACP checkout route 403 agent_checkout_disabled and leaves discovery public", async () => {
    assert.equal((await h.acpCreate()).status, 201);
    await setSettings(h, { "agentic.acpEnabled": "false" });
    const refused = await h.acpCreate();
    assert.equal(refused.status, 403);
    assert.deepEqual(refused.json, { error: "agent_checkout_disabled" });
    assert.equal((await h.acp("GET", "/api/acp/checkout_sessions/anything")).status, 403);
    assert.equal((await h.app.request("/.well-known/acp.json")).status, 200);
    await setSettings(h, { "agentic.acpEnabled": "true" });
    assert.equal((await h.acpCreate()).status, 201);
  });

  test("agentic.acpEnabled=false also blocks UCP checkout create, update and complete with 403 agent_checkout_disabled while keeping discovery and reads open", async () => {
    await setSettings(h, { "agentic.acpEnabled": "true" });
    const open = await h.ucpCreate();
    assert.equal(open.status, 200);
    const id = open.out.id as string;

    await setSettings(h, { "agentic.acpEnabled": "false" });
    try {
      const created = await h.ucpCreate();
      assert.equal(created.status, 403, JSON.stringify(created.json));
      assert.equal(created.json.error.data.code, "agent_checkout_disabled");

      const updated = await h.ucp("update_checkout", { id, checkout: { line_items: [{ item: { id: h.shop.A.gid }, quantity: 2 }] } });
      assert.equal(updated.status, 403, JSON.stringify(updated.json));
      assert.equal(updated.json.error.data.code, "agent_checkout_disabled");

      const chargesBefore = h.stripe.paymentIntentCalls.length;
      const completed = await h.ucpComplete(id, "ucp-disabled-complete");
      assert.equal(completed.status, 403, JSON.stringify(completed.json));
      assert.equal(completed.json.error.data.code, "agent_checkout_disabled");
      assert.equal(h.stripe.paymentIntentCalls.length, chargesBefore, "nothing was charged");

      assert.equal((await h.app.request("/.well-known/ucp")).status, 200);
      assert.equal((await h.ucp("get_checkout", { id })).status, 200);
    } finally {
      await setSettings(h, { "agentic.acpEnabled": "true" });
    }
    const ok = await h.ucpComplete(id, "ucp-disabled-complete");
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.out.status, "completed");

    // Replaying an already-completed checkout after the switch is turned off still returns the receipt.
    await setSettings(h, { "agentic.acpEnabled": "false" });
    try {
      const replay = await h.ucpComplete(id, "ucp-disabled-complete");
      assert.equal(replay.status, 200, JSON.stringify(replay.json));
      assert.equal(replay.out.status, "completed");
    } finally {
      await setSettings(h, { "agentic.acpEnabled": "true" });
    }
  });

  test("agentic.maxOrderMinor refuses an ACP completion over the cap and takes the order at or under it", async () => {
    const created = await h.acpCreate();
    const total = created.json.totals.find((x: Json) => x.type === "total").amount as number;
    await setSettings(h, { "agentic.maxOrderMinor": String(total - 1) });
    const charges = h.stripe.paymentIntentCalls.length;
    const over = await h.acpComplete(created.json.id, "spt_test_over");
    assert.equal(over.status, 403, JSON.stringify(over.json));
    assert.equal(over.json.code, "agent_allowance_exceeded");
    assert.equal(h.stripe.paymentIntentCalls.length, charges, "nothing was charged");
    await setSettings(h, { "agentic.maxOrderMinor": String(total) });
    const at = await h.acpComplete(created.json.id, "spt_test_at");
    assert.equal(at.status, 200, JSON.stringify(at.json));
    assert.equal(at.json.status, "completed");
  });

  test("agentic.maxOrderMinor refuses a UCP completion over the cap (403) and takes it once the cap is lifted", async () => {
    await setSettings(h, {});
    const created = await h.ucpCreate();
    assert.ok(created.out?.id, JSON.stringify(created.json));
    await setSettings(h, { "agentic.maxOrderMinor": "1" });
    const over = await h.ucpComplete(created.out.id, "ucp-over");
    assert.equal(over.status, 403, JSON.stringify(over.json));
    assert.equal(over.json.error.data.code, "agent_allowance_exceeded");
    await setSettings(h, {});
    const ok = await h.ucpComplete(created.out.id, "ucp-ok");
    assert.equal(ok.status, 200);
    assert.equal(ok.out.status, "completed", JSON.stringify(ok.json));
  });

  test("an ACP checkout started under the cap and updated over it is refused at completion; nothing is charged", async () => {
    await setSettings(h, {});
    const created = await h.acpCreate();
    const unit = created.json.totals.find((x: Json) => x.type === "total").amount as number;
    await setSettings(h, { "agentic.maxOrderMinor": String(unit) });
    const updated = await h.acp("POST", `/api/acp/checkout_sessions/${created.json.id}`, { line_items: [{ id: h.shop.A.gid, quantity: 3 }] });
    assert.equal(updated.status, 200, JSON.stringify(updated.json));
    const charges = h.stripe.paymentIntentCalls.length;
    const over = await h.acpComplete(created.json.id, "spt_test_mutated");
    assert.equal(over.status, 403, JSON.stringify(over.json));
    assert.equal(over.json.code, "agent_allowance_exceeded");
    assert.equal(h.stripe.paymentIntentCalls.length, charges, "nothing was charged");
    await setSettings(h, {});
  });

  test("the cap is in the shop's currency: a total in another currency is over it (fail closed), never compared number to number", async () => {
    await setSettings(h, { "agentic.maxOrderMinor": "50000" });
    const allowance = await agentAllowance(h.t.db, h.shop.orgId);
    assert.equal(allowance.maxOrderMinor, 50000n);
    const shopCurrency = allowance.currency;
    assert.match(shopCurrency, /^[A-Z]{3}$/);
    const other = shopCurrency === "JPY" ? "USD" : "JPY";
    assert.equal(overAllowance(49_999n, shopCurrency.toLowerCase(), allowance), false, "currency codes compare case-insensitively");
    assert.equal(overAllowance(50_000n, shopCurrency, allowance), false);
    assert.equal(overAllowance(50_001n, shopCurrency, allowance), true);
    assert.equal(overAllowance(1n, other, allowance), true, "another currency's minor units are not the shop's");
    assert.equal(overAllowance(10n ** 20n, other, { ...allowance, maxOrderMinor: null }), false, "no cap: nothing is over it");
    await setSettings(h, {});
  });

  test("the Agentic commerce settings page shows the switches, the ACP discovery URL, the vault state and agent counts", async () => {
    const owner = (await createKey(h.t.db, { orgId: h.shop.orgId, kind: "person", role: "owner", display: "Owner" })).key;
    const page = (await (await h.app.request(`/admin/v1/orgs/${h.shop.orgId}/settings-pages/agentic`, { headers: { authorization: `Bearer ${owner}` } })).json()) as Json;
    assert.deepEqual(Object.keys(page.settings).sort(), ["agentic.acpEnabled", "agentic.maxOrderMinor"]);
    assert.equal(page.status.testPaymentVaultEnabled, false);
    assert.equal(page.status.activePlatforms, 0);
    assert.ok(page.status.recentAgentCheckouts.count >= 2);
    assert.ok("acp" in page.status.discovery);
    const patch = (settings: Json) => h.app.request(`/admin/v1/orgs/${h.shop.orgId}/settings`, {
      method: "PATCH", headers: { authorization: `Bearer ${owner}`, "content-type": "application/json", "idempotency-key": randomUUID() }, body: JSON.stringify(settings),
    });
    assert.equal((await patch({ agentic: { maxOrderMinor: "0" } })).status, 400, "a cap of zero is not a number of minor units");
    assert.equal((await patch({ agentic: { maxOrderMinor: "12.5" } })).status, 400);
    assert.equal((await patch({ agentic: { acpEnabled: "maybe" } })).status, 400);
    const okPatch = await patch({ agentic: { maxOrderMinor: "50000", acpEnabled: "true" } });
    assert.equal(okPatch.status, 200, await okPatch.text());
    const saved = (await (await h.app.request(`/admin/v1/orgs/${h.shop.orgId}/settings-pages/agentic`, { headers: { authorization: `Bearer ${owner}` } })).json()) as Json;
    assert.deepEqual(saved.settings, { "agentic.acpEnabled": "true", "agentic.maxOrderMinor": "50000" });
  });
});

describe("store backups", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let orgId: string, other: string;
  let owner: string, staff: string;
  let storage: MediaStoragePort;
  let nowMs = Date.now();
  const now = () => new Date(nowMs);

  before(async () => {
    t = await testDatabase("backups1");
    const shop = await seedShop(t.db, { stockA: 5 });
    orgId = shop.orgId;
    other = (await seedShop(t.db)).orgId;
    storage = memoryStorage();
    app = await createApp(t.db, fakeDeps(new FakeStripe()), {
      admin: { ...adminDepsFromEnv({}), mediaStorage: storage, backups: { secret: SECRET, publicUrl: PUBLIC_URL, now } },
      outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
    });
    owner = (await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Owner" })).key;
    staff = (await createKey(t.db, { orgId, kind: "person", role: "staff", display: "Staff" })).key;
  });
  after(async () => { await t.drop(); });

  const admin = async (key: string, method: string, path: string, body?: unknown, org = orgId) => {
    const res = await app.request(`/admin/v1/orgs/${org}${path}`, {
      method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": randomUUID() }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Json };
  };
  const download = (url: string) => app.request(new URL(url).pathname + new URL(url).search);

  test("an owner makes a snapshot: manifest digest, row counts, a private object, and a signed download that streams the bundle", async () => {
    const made = await admin(owner, "POST", "/backups");
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const snap = made.json.snapshot;
    assert.equal(snap.status, "completed");
    assert.equal(snap.trigger, "manual");
    assert.match(snap.manifestSha256, /^[0-9a-f]{64}$/);
    assert.ok(snap.tableCount > 100);
    assert.ok(Number(snap.rowCount) > 0);
    assert.match(snap.downloadUrl, /\/backups\/[0-9a-f-]+\/[0-9a-f-]+\?exp=\d+&sig=/);
    assert.equal(JSON.stringify(snap).includes("storageKey"), false);

    const [row] = await t.db.select().from(backupSnapshots).where(and(eq(backupSnapshots.orgId, orgId), eq(backupSnapshots.id, snap.id)));
    assert.match(row.storageKey!, new RegExp(`^${orgId}/backup/[0-9a-f-]{36}$`));
    assert.equal(row.contentFallback, null);
    const res = await download(snap.downloadUrl);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.match(res.headers.get("content-disposition")!, /^attachment; filename="archway-backup-/);
    const lines = unbundle(new Uint8Array(await res.arrayBuffer()));
    const header = JSON.parse(lines[0]);
    assert.equal(header.format, "archway.commerce.backup_bundle.v1");
    assert.equal(header.manifest.orgId, orgId);
    assert.equal(createHash("sha256").update(JSON.stringify(header.manifest, null, 2) + "\n").digest("hex"), snap.manifestSha256);
    // The export's own exclusions hold: no backup table, no credential column, and nothing of another shop.
    const text = lines.join("\n");
    for (const table of Object.keys(EXCLUDED_TABLES)) assert.equal(text.includes(`"table":"${table}"`), false, table);
    assert.equal(text.includes(other), false);
  });

  test("a forged signature is 403 and an expired link is 410, and neither reveals anything", async () => {
    const [{ snapshots }] = [(await admin(owner, "GET", "/backups")).json] as Json[];
    const url = new URL(snapshots[0].downloadUrl);
    const forged = new URL(url); forged.searchParams.set("sig", "x".repeat(43));
    assert.equal((await download(forged.toString())).status, 403);
    const stretched = new URL(url); stretched.searchParams.set("exp", String(Number(url.searchParams.get("exp")) + 3600));
    assert.equal((await download(stretched.toString())).status, 403, "a longer expiry invalidates the signature");
    const unknown = new URL(url); unknown.pathname = `/backups/${orgId}/${randomUUID()}`;
    assert.equal((await download(unknown.toString())).status, 403, "an unknown snapshot looks like a forged link");
    const crossOrg = new URL(url); crossOrg.pathname = `/backups/${other}/${snapshots[0].id}`;
    assert.equal((await download(crossOrg.toString())).status, 403);
    assert.equal((await download(url.toString())).status, 200);
    nowMs += 16 * 60_000;
    assert.equal((await download(url.toString())).status, 410, "the link lives 15 minutes");
    nowMs -= 16 * 60_000;
  });

  test("snapshots are the owner's: staff get 403 on read and write, an agent's request waits for approval, and another shop's owner sees none of them", async () => {
    assert.equal((await admin(staff, "GET", "/backups")).status, 403);
    assert.equal((await admin(staff, "POST", "/backups")).status, 403);
    assert.equal((await admin(staff, "PUT", "/backups/schedule", { enabled: true, cadence: "daily" })).status, 403);
    // A staff key scoped to the shop's settings is still not an owner.
    const settingsStaff = (await createKey(t.db, { orgId, kind: "person", role: "staff", display: "Settings staff", access: { permissionMode: "scoped", scopes: ["read_settings", "write_settings"] } })).key;
    for (const [method, path, body] of [["GET", "/backups"], ["POST", "/backups"], ["PUT", "/backups/schedule", { enabled: true, cadence: "daily" }], ["GET", "/billing"]] as const) {
      assert.equal((await admin(settingsStaff, method, path, body)).status, 403, `${method} ${path}`);
    }
    const agent = (await createKey(t.db, { orgId, kind: "agent", display: "Agent", onBehalfOf: (await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Principal" })).id })).key;
    const asked = await admin(agent, "POST", "/backups");
    assert.equal(asked.status, 202, JSON.stringify(asked.json));
    assert.equal(asked.json.status, "pending_approval");
    const strangerKey = (await createKey(t.db, { orgId: other, kind: "person", role: "owner", display: "Other" })).key;
    assert.ok([401, 403].includes((await admin(strangerKey, "GET", "/backups", undefined, orgId)).status));
    assert.deepEqual((await admin(strangerKey, "GET", "/backups", undefined, other)).json.snapshots, []);
  });

  test("the schedule is created, replaced and validated; turning it off clears the next run", async () => {
    const initial = (await admin(owner, "GET", "/backups")).json.schedule;
    assert.deepEqual(initial, { enabled: false, cadence: "weekly", retentionDays: 30, lastRunAt: null, nextRunAt: null });
    const set = await admin(owner, "PUT", "/backups/schedule", { enabled: true, cadence: "daily", retentionDays: 14 });
    assert.equal(set.status, 200, JSON.stringify(set.json));
    assert.equal(set.json.schedule.cadence, "daily");
    assert.ok(set.json.schedule.nextRunAt);
    assert.equal((await admin(owner, "PUT", "/backups/schedule", { enabled: true, cadence: "hourly" })).status, 400);
    assert.equal((await admin(owner, "PUT", "/backups/schedule", { enabled: true, cadence: "daily", retentionDays: 3 })).status, 400);
    assert.equal((await admin(owner, "PUT", "/backups/schedule", { enabled: true, cadence: "daily", retentionDays: 400 })).status, 400);
    assert.equal((await admin(owner, "PUT", "/backups/schedule", { enabled: "yes", cadence: "daily" })).status, 400);
    const off = await admin(owner, "PUT", "/backups/schedule", { enabled: false, cadence: "weekly", retentionDays: 30 });
    assert.deepEqual(off.json.schedule, { enabled: false, cadence: "weekly", retentionDays: 30, lastRunAt: null, nextRunAt: null });
    const rows = await t.db.select().from(backupSchedules).where(eq(backupSchedules.orgId, orgId));
    assert.equal(rows.length, 1);
  });

  test("a due schedule makes a scheduled snapshot, moves on, and expired snapshots are removed with their private objects", async () => {
    await admin(owner, "PUT", "/backups/schedule", { enabled: true, cadence: "daily", retentionDays: 7 });
    const deps = { storage, secret: SECRET, publicUrl: PUBLIC_URL, now };
    assert.deepEqual(await runDueBackups(t.db, deps), { made: 0, failed: 0, pruned: 0, deferred: 0 }, "not due yet");
    nowMs += 25 * 3600_000;
    const run = await runDueBackups(t.db, deps);
    assert.equal(run.made, 1);
    const scheduled = (await t.db.select().from(backupSnapshots).where(and(eq(backupSnapshots.orgId, orgId), eq(backupSnapshots.trigger, "scheduled"))))[0];
    assert.equal(scheduled.status, "completed");
    assert.ok(scheduled.expiresAt!.getTime() - scheduled.completedAt!.getTime() === 7 * 86_400_000);
    assert.ok(await storage.readPrivate!(scheduled.storageKey!));
    nowMs += 8 * 86_400_000;
    await admin(owner, "PUT", "/backups/schedule", { enabled: false, cadence: "daily", retentionDays: 7 });
    const later = await runDueBackups(t.db, deps);
    assert.equal(later.pruned, 1, "the scheduled snapshot (7 days) goes; the manual ones (30 days) stay");
    assert.equal(await storage.readPrivate!(scheduled.storageKey!), null);
    assert.equal((await t.db.select().from(backupSnapshots).where(eq(backupSnapshots.id, scheduled.id))).length, 0);
  });

  test("a storage that cannot keep a private file keeps the bundle as text in the row, and the download reads it back", async () => {
    const { putPrivate: _put, readPrivate: _read, deletePrivate: _del, ...bare } = memoryStorage();
    const noPrivate: MediaStoragePort = bare;
    const made = await t.db.transaction(async (tx) => (await import("../ops/backups.ts")).startSnapshot(tx, orgId, "manual", null, now()));
    const done = await completeSnapshot(t.db, { storage: noPrivate, secret: SECRET, publicUrl: PUBLIC_URL, now }, orgId, made.id);
    assert.equal(done.status, "completed");
    assert.equal(done.storageKey, null);
    assert.ok(done.contentFallback);
    const bytes = await readSnapshotBytes({ storage: noPrivate }, done);
    assert.equal(JSON.parse(unbundle(bytes!)[0]).manifest.orgId, orgId);
    const url = backupDownloadUrl(PUBLIC_URL, SECRET, done, now());
    assert.equal((await download(url)).status, 200);
  });

  test("completing a snapshot twice makes one export", async () => {
    const made = await t.db.transaction(async (tx) => (await import("../ops/backups.ts")).startSnapshot(tx, orgId, "manual", null, now()));
    const deps = { storage, secret: SECRET, publicUrl: PUBLIC_URL, now };
    const [a, b] = await Promise.all([completeSnapshot(t.db, deps, orgId, made.id), completeSnapshot(t.db, deps, orgId, made.id)]);
    assert.ok([a, b].some((s) => s.status === "completed"));
    const keys = (await t.db.select().from(backupSnapshots).where(eq(backupSnapshots.id, made.id))).map((r) => r.storageKey);
    assert.equal(keys.length, 1);
  });
});

describe("scheduled backups cron (/internal/cron/store-backups)", () => {
  const CRON = "cron-secret-for-the-store-backups-test-0123456789";
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let on: string, off: string, never: string;
  let nowMs = Date.now();
  const now = () => new Date(nowMs);

  before(async () => {
    t = await testDatabase("backups_cron");
    on = (await seedShop(t.db)).orgId;
    off = (await seedShop(t.db)).orgId;
    never = (await seedShop(t.db)).orgId;
    app = await createApp(t.db, fakeDeps(new FakeStripe()), {
      admin: { ...adminDepsFromEnv({}), mediaStorage: memoryStorage(), backups: { secret: SECRET, publicUrl: PUBLIC_URL, now } },
      outbox: outboxDepsFromEnv({ CRON_SECRET: CRON }), email: emailDepsFromEnv({}),
    });
    const owner = async (orgId: string) => (await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Owner" })).key;
    for (const [orgId, schedule] of [[on, { enabled: true, cadence: "daily", retentionDays: 7 }], [off, { enabled: false, cadence: "daily", retentionDays: 7 }]] as const) {
      const res = await app.request(`/admin/v1/orgs/${orgId}/backups/schedule`, {
        method: "PUT", headers: { authorization: `Bearer ${await owner(orgId)}`, "content-type": "application/json", "idempotency-key": randomUUID() }, body: JSON.stringify(schedule),
      });
      assert.equal(res.status, 200, await res.text());
    }
    // A schedule that is off is skipped even when its stored next run is long past.
    await t.db.update(backupSchedules).set({ nextRunAt: new Date(nowMs - 30 * 86_400_000) }).where(eq(backupSchedules.orgId, off));
  });
  after(async () => { await t.drop(); });

  /** `authorization: null` sends no header at all. */
  const cron = (method = "POST", authorization: string | null = `Bearer ${CRON}`) =>
    app.request("/internal/cron/store-backups", { method, headers: authorization === null ? {} : { authorization } });
  const scheduled = async (orgId: string) => (await t.db.select().from(backupSnapshots).where(and(eq(backupSnapshots.orgId, orgId), eq(backupSnapshots.trigger, "scheduled"))));

  test("wants the cron secret: none or a wrong one is 401 and runs nothing", async () => {
    nowMs += 25 * 3600_000;
    assert.equal((await cron("POST", null)).status, 401);
    assert.equal((await cron("POST", "Bearer not-the-secret")).status, 401);
    assert.equal((await scheduled(on)).length, 0);
  });

  test("runs the due schedule once per cadence window, answers no-store JSON, and skips shops whose schedule is off or unset", async () => {
    const first = await cron();
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.deepEqual(await first.json(), { made: 1, failed: 0, pruned: 0, deferred: 0 });
    const made = await scheduled(on);
    assert.equal(made.length, 1);
    assert.equal(made[0].status, "completed");
    assert.equal((await scheduled(off)).length, 0, "a schedule that is off makes nothing");
    assert.equal((await scheduled(never)).length, 0, "a shop without a schedule makes nothing");

    // Vercel Cron calls with GET; a second tick in the same window makes nothing more.
    const again = await cron("GET");
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { made: 0, failed: 0, pruned: 0, deferred: 0 });
    nowMs += 23 * 3600_000;
    assert.equal(((await (await cron()).json()) as Json).made, 0, "still inside the daily window");
    assert.equal((await scheduled(on)).length, 1);
    const [row] = await t.db.select().from(backupSchedules).where(eq(backupSchedules.orgId, on));
    assert.ok(row.nextRunAt!.getTime() > nowMs, "the schedule moved on");
  });

  test("two ticks that overlap make one snapshot, not two", async () => {
    nowMs += 2 * 3600_000;
    const [a, b] = await Promise.all([cron(), cron()]);
    const bodies = [(await a.json()) as Json, (await b.json()) as Json];
    assert.equal(bodies[0].made + bodies[1].made, 1, JSON.stringify(bodies));
    assert.equal((await scheduled(on)).length, 2);
    assert.equal((await scheduled(off)).length, 0);
  });
});
