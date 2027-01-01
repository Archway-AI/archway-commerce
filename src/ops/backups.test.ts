import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { after, before, describe, test } from "node:test";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { createApp } from "../server.ts";
import { memoryStorage } from "../storage/memory.ts";
import type { MediaStoragePort } from "../storage/port.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { completeSnapshot, startSnapshot } from "./backups.ts";
import { setLogSink } from "./log.ts";

const SECRET = "backup-test-signing-secret-0123456789abcd";
const PUBLIC_URL = "http://archway.test";
const SHARED_TOKEN = "shared-staff-admin-token-for-backups-test";

describe("backup route access and bounded snapshot bundling", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  let orgId: string;
  let ownerKey: string;
  let restoreLog: () => void;
  const storage = memoryStorage();

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("backups_hardening");
    orgId = (await seedShop(t.db)).orgId;
    ownerKey = (await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Owner" })).key;
    app = await createApp(t.db, fakeDeps(new FakeStripe()), {
      admin: {
        ...adminDepsFromEnv({ ARCHWAY_ADMIN_TOKEN: SHARED_TOKEN, ARCHWAY_ADMIN_TOKEN_ORG: orgId }),
        mediaStorage: storage,
        backups: { secret: SECRET, publicUrl: PUBLIC_URL },
      },
      outbox: outboxDepsFromEnv({}),
      email: emailDepsFromEnv({}),
    });
  });

  after(async () => {
    restoreLog();
    await t?.drop();
  });

  test("shared staff admin token gets 403 on GET /backups while owner key gets 200", async () => {
    const sharedRes = await app.request(`/admin/v1/orgs/${orgId}/backups`, {
      headers: { authorization: `Bearer ${SHARED_TOKEN}` },
    });
    assert.equal(sharedRes.status, 403);

    const ownerRes = await app.request(`/admin/v1/orgs/${orgId}/backups`, {
      headers: { authorization: `Bearer ${ownerKey}` },
    });
    assert.equal(ownerRes.status, 200);
  });

  test("completeSnapshot enforces maxBackupBytes, records backup_too_large, and cleans up temp dirs", async () => {
    const backupDirs = () => new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("archway-backup-")));
    const beforeDirs = backupDirs();

    let putCalled = false;
    const trackingStorage: MediaStoragePort = {
      ...storage,
      putPrivate: async (input) => {
        putCalled = true;
        return storage.putPrivate!(input);
      },
    };

    const pending = await t.db.transaction((tx) => startSnapshot(tx, orgId, "manual", null));
    const failed = await completeSnapshot(
      t.db,
      { storage: trackingStorage, secret: SECRET, publicUrl: PUBLIC_URL, maxBackupBytes: 64 },
      orgId,
      pending.id,
    );
    assert.equal(failed.status, "failed");
    assert.equal(failed.errorCode, "backup_too_large");
    assert.equal(failed.storageKey, null);
    assert.equal(putCalled, false);
    assert.deepEqual([...backupDirs()].filter((d) => !beforeDirs.has(d)), []);

    const okPending = await t.db.transaction((tx) => startSnapshot(tx, orgId, "manual", null));
    const ok = await completeSnapshot(
      t.db,
      { storage: trackingStorage, secret: SECRET, publicUrl: PUBLIC_URL },
      orgId,
      okPending.id,
    );
    assert.equal(ok.status, "completed");
    assert.equal(putCalled, true);
    assert.ok(ok.byteSize > 0n);
    assert.deepEqual([...backupDirs()].filter((d) => !beforeDirs.has(d)), []);
  });
});
