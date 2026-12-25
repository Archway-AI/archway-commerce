// Subscription billing-authority switch (`subscriptions.billingAuthority`):
//   - When set to `"external"` (e.g., an external scheduler such as Archway Subscriptions owns recurring billing),
//     Commerce's built-in MIT scheduler skips scanning/claiming/charging due cycles so dual schedulers cannot double-charge.
//   - Already-`sent` expired leases still transition safely to `"unknown"` during `runDueMitCycles` so in-flight money is reconciled.
//   - Default (`"commerce"` / unset) runs scheduled MIT cycles normally.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq } from "drizzle-orm";
import * as cm from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { invalidateShopSettings } from "../shop/settings.ts";
import { runDueMitCycles, scanAndClaimDueMitCycles } from "./mit-scheduler.ts";
import { fixture } from "./p2c-support.ts";

test("subscriptions.billingAuthority = external skips scheduled MIT claims and charges while keeping expired-lease reconciliation active", async (t) => {
  const { admin, db, orgId, contract, now, gateway, requests, route } = await fixture(t);
  const setAuthority = async (billingAuthority: "commerce" | "external") => {
    await admin.insert(cm.shopSettingsRows).values({
      orgId,
      settings: { "subscriptions.billingAuthority": billingAuthority },
    }).onConflictDoUpdate({
      target: cm.shopSettingsRows.orgId,
      set: { settings: { "subscriptions.billingAuthority": billingAuthority } },
    });
    invalidateShopSettings(admin, orgId);
    invalidateShopSettings(db, orgId);
  };
  await setAuthority("external");

  const infoLogs: Record<string, unknown>[] = [];
  t.after(setLogSink((line, level) => {
    if (level === "info") infoLogs.push(JSON.parse(line));
  }));

  // 1) Neither scanAndClaimDueMitCycles nor runDueMitCycles initiates a claim or gateway charge.
  const scanned = await scanAndClaimDueMitCycles(db, orgId, now);
  assert.deepEqual(scanned, []);
  await runDueMitCycles(db, orgId, new Map([[route.merchantAccountId, gateway]]), now);
  assert.equal(requests.length, 0);
  assert.equal((await admin.select().from(cm.subscriptionCycleCharges)).length, 0);
  assert.equal((await admin.select().from(cm.orders)).length, 0);
  assert.ok(infoLogs.some((e) => e.event === "mit.scheduler.skipped_external_authority" && e.orgId === orgId));

  // 2) An already-sent expired lease from before switching to external authority still moves to `unknown` for reconciliation.
  const expiredClaimId = randomUUID();
  await admin.insert(cm.subscriptionCycleCharges).values({
    orgId,
    id: expiredClaimId,
    contractId: contract.id,
    cycleIndex: 99,
    billingEngine: "archway_mit",
    paymentProvider: contract.paymentProvider,
    providerAccountId: contract.providerAccountId,
    merchantAccountId: contract.merchantAccountId,
    claimState: "sent",
    claimFence: 1,
    billingRevision: contract.billingRevision,
    idempotencyKey: `ext-auth-expired-${expiredClaimId}`,
    originTime: now,
    paySentAt: new Date(now.getTime() - 120_000),
    leaseUntil: new Date(now.getTime() - 60_000),
    createdAt: new Date(now.getTime() - 120_000),
  });
  await runDueMitCycles(db, orgId, new Map([[route.merchantAccountId, gateway]]), now);
  const [reconciled] = await admin.select().from(cm.subscriptionCycleCharges)
    .where(eq(cm.subscriptionCycleCharges.id, expiredClaimId));
  assert.equal(reconciled.claimState, "unknown");
  assert.equal(requests.length, 0, "external authority must still make zero new gateway charges");

  // 3) Switching authority back to `"commerce"` resumes scheduled MIT billing cleanly.
  await setAuthority("commerce");
  await runDueMitCycles(db, orgId, new Map([[route.merchantAccountId, gateway]]), now);
  assert.equal(requests.length, 1);
  assert.equal((await admin.select().from(cm.orders)).length, 1);
  assert.equal((await admin.select().from(cm.subscriptionContracts).where(eq(cm.subscriptionContracts.id, contract.id)))[0].cyclesBilled, 1);
});
