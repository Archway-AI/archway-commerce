// A subscription action only a person may ask for is only a person's to run, at the approval's execute too (second-model review P2-3 on PR #139):
// a person's approved request is refused to an agent key over HTTP (POST /approvals/:id/execute) and to an app, before anything runs, as
// cm.order.clear_line_tax_review is. Real HTTP, Postgres and standalone governance.
import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { govPolicy, govRequests } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { actorForKey, createKey } from "./keys.ts";
import { SUBSCRIPTION_PERSON_ONLY } from "./person-only.ts";
import { GovernanceError } from "./port.ts";
import { runApproved } from "./run.ts";
import type { GovRuntime } from "./run.ts";
import { standaloneGovernance } from "./standalone.ts";

const ACTIONS = [...SUBSCRIPTION_PERSON_ONLY].sort();

describe("an approved person-only subscription request: an agent key or an app cannot run it", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let restoreLog: () => void;
  before(async () => { restoreLog = setLogSink(() => {}); t = await testDatabase("subexec"); });
  after(async () => { restoreLog(); await t.drop(); });

  test("each action: a staff member's request, approved, is refused 403 person_only to an agent key at POST /approvals/:id/execute and to an app; it stays approved and unrun", async () => {
    const shop = await seedShop(t.db);
    const gov = standaloneGovernance(t.db);
    const app = await createApp(t.db, fakeDeps(new FakeStripe()), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}), governance: gov });
    await t.db.insert(govPolicy).values({ orgId: shop.orgId, rules: Object.fromEntries(ACTIONS.map((a) => [a, { level: 1 }])) });
    const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
    const agent = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Billing bot", onBehalfOf: staff.id });
    const staffActor = (await actorForKey(t.db, shop.orgId, staff.key))!;
    const appActor = { ...staffActor, kind: "agent" as const, app: { appId: "app_1", installationId: "inst_1", title: "An app", clientId: "client_1" } };
    const rt = { gov } as unknown as GovRuntime;
    for (const action of ACTIONS) {
      const params = { contractId: randomUUID(), draftId: randomUUID(), idempotencyKey: "k", skippedAt: "2027-01-06" };
      const asked = await gov.submit({ action, params, actor: staffActor, idempotencyKey: randomUUIDv7() });
      assert.equal(asked.status, "pending", action);
      await t.db.update(govRequests).set({ status: "approved", approval: "person", approverId: "external-approver" })
        .where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.id, asked.id)));

      const res = await app.request(`/admin/v1/orgs/${shop.orgId}/approvals/${asked.id}/execute`, { method: "POST", headers: { authorization: `Bearer ${agent.key}` } });
      const body = (await res.json()) as { code?: string };
      assert.deepEqual([action, res.status, body.code], [action, 403, "person_only"]);
      await assert.rejects(runApproved(rt, shop.orgId, asked.id, appActor), (e: unknown) => e instanceof GovernanceError && e.code === "person_only", action);
      const [row] = await t.db.select({ status: govRequests.status }).from(govRequests).where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.id, asked.id)));
      assert.deepEqual([action, row.status], [action, "approved"], "nothing ran");
    }
  });
});
