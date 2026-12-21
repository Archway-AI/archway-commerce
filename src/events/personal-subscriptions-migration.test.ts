// CORRECT5: db/0518 sets personal_data = false on subscriptions an agent key without customer_pii made or re-pointed before the column existed, and only on those. The file is run on planted data:
// subscriptions and the executed requests that made them, written as the real routes write them (topic and address as the agent typed them, the address stored as the server stores it).
import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { createKey } from "../governance/keys.ts";

const MIGRATION = readFileSync(new URL("../../db/0518_webhook_subscription_personal_data.sql", import.meta.url), "utf8");
let t: Awaited<ReturnType<typeof testDatabase>>;
let orgId = ""; let unscoped = ""; let scoped = ""; let person = "";
let legacy = 9_000_000;

async function subscription(topic: string, callbackUrl: string, extra: { filter?: string | null; installation?: string | null } = {}) {
  const id = randomUUIDv7();
  await t.pool.query("insert into base.cm__webhook_subscriptions (org_id, id, legacy_id, topic, callback_url, filter, installation_id, personal_data) values ($1,$2,$3,$4,$5,$6,$7,true)",
    [orgId, id, ++legacy, topic, callbackUrl, extra.filter ?? null, null]);
  return id;
}
async function request(requester: string, action: string, params: unknown, status = "executed", subscriptionId?: string) {
  const outcome = subscriptionId ? { ok: true, detail: { status: 201, body: { userErrors: [], webhookSubscription: { uuid: subscriptionId } } } } : null;
  await t.pool.query(`insert into base.cm__gov_requests (org_id, id, action, params, params_sha256, moves_money, level, requester, requester_id, idempotency_key, status, executor, reason, expires_at, outcome)
    values ($1,$2,$3,$4,'x',false,0,'{}',$5,$6,$7,'commerce','test', now() + interval '1 day', $8)`, [orgId, randomUUIDv7(), action, JSON.stringify(params), requester, randomUUID(), status, outcome && JSON.stringify(outcome)]);
}
const subscribed = (topic: string, uri: string, field = "callbackUrl") => ({ body: { topic, webhookSubscription: { [field]: uri } } });
const flag = async (id: string) => (await t.pool.query("select personal_data from base.cm__webhook_subscriptions where org_id = $1 and id = $2", [orgId, id])).rows[0].personal_data as boolean;
const migrate = () => t.pool.query(MIGRATION);

before(async () => {
  t = await testDatabase("c5mig");
  orgId = (await seedShop(t.db, { stockA: 5 })).orgId;
  const staff = await createKey(t.db, { orgId, kind: "person", role: "staff", display: "Sam" });
  person = staff.id;
  unscoped = (await createKey(t.db, { orgId, kind: "agent", display: "Ops Agent", onBehalfOf: staff.id })).id;
  scoped = (await createKey(t.db, { orgId, kind: "agent", display: "Support Agent", onBehalfOf: staff.id })).id;
  await t.pool.query("update base.cm__gov_keys set scopes = array['customer_pii'] where org_id = $1 and id = $2", [orgId, scoped]);
});
after(async () => { await t?.drop(); });

describe("db/0518 on subscriptions made before the column existed", () => {
  test("matches by topic and by the address as stored: case, :443, #fragment and a missing slash do not hide a subscription; another topic at the same address stays true", async () => {
    const stored = "https://hooks.example.com/in";
    const cases: [string, string, string, string][] = [
      ["orders/create", "https://Hooks.Example.COM/in", "typed in mixed case", "ORDERS_CREATE"],
      ["customers/update", "https://hooks.example.com:443/in", "typed with the default port", "customers/update"],
      ["orders/paid", "https://hooks.example.com/in#frag", "typed with a fragment", "orders/paid"],
      ["orders/updated", "https://hooks.example.com/in", "plain", "Orders/Updated"],
    ];
    const ids: string[] = [];
    for (const [topic, typed, , asked] of cases) { ids.push(await subscription(topic, stored)); await request(unscoped, "cm.webhook.subscribe", subscribed(asked, typed)); }
    const bare = await subscription("shop/update", "https://bare.example.com/");
    await request(unscoped, "cm.webhook.subscribe", subscribed("shop/update", "https://bare.example.com", "uri"));
    const ownerOtherTopic = await subscription("orders/cancelled", stored);
    await request(unscoped, "cm.webhook.subscribe", subscribed("orders/create", stored));
    const ownerOwn = await subscription("orders/fulfilled", stored);
    await request(person, "cm.webhook.subscribe", subscribed("orders/fulfilled", stored));
    const scopedOwn = await subscription("orders/edited", stored);
    await request(scoped, "cm.webhook.subscribe", subscribed("orders/edited", stored));
    const notRun = await subscription("customers/create", stored);
    await request(unscoped, "cm.webhook.subscribe", subscribed("customers/create", stored), "rejected");
    await migrate();
    for (const [i, [, , why]] of cases.entries()) assert.equal(await flag(ids[i]!), false, why);
    assert.equal(await flag(bare), false, "an address with no path is stored with one");
    assert.equal(await flag(ownerOtherTopic), true, "an owner's subscription on another topic at the same address stays");
    assert.equal(await flag(ownerOwn), true, "a person's own stays");
    assert.equal(await flag(scopedOwn), true, "an agent with customer_pii: stays");
    assert.equal(await flag(notRun), true, "a request that never ran changed nothing");
  });

  test("an agent that re-pointed or re-filtered a subscription (an executed cm.webhook.update) makes it false, wherever it points now; a name change alone does not", async () => {
    const repointed = await subscription("orders/create", "https://later.example.com/moved");
    await request(unscoped, "cm.webhook.update", { id: repointed, body: { webhookSubscription: { callbackUrl: "https://later.example.com/moved" } } });
    const refiltered = await subscription("orders/paid", "https://owner.example.com/own", { filter: "email:x" });
    await request(unscoped, "cm.webhook.update", { id: refiltered, body: { webhookSubscription: { filter: "email:x" } } });
    const renamed = await subscription("orders/updated", "https://owner.example.com/other");
    await request(unscoped, "cm.webhook.update", { id: renamed, body: { webhookSubscription: { name: "mine" } } });
    const byScoped = await subscription("orders/cancelled", "https://owner.example.com/third");
    await request(scoped, "cm.webhook.update", { id: byScoped, body: { webhookSubscription: { callbackUrl: "https://owner.example.com/third" } } });
    await migrate();
    assert.equal(await flag(repointed), false);
    assert.equal(await flag(refiltered), false);
    assert.equal(await flag(renamed), true);
    assert.equal(await flag(byScoped), true);
  });

  test("a subscription an agent made and an owner later moved stays false when the request's recorded outcome names it; with no outcome the old address cannot be matched, and it stays true", async () => {
    const named = await subscription("orders/create", "https://moved-by-owner.example.com/new");
    await request(unscoped, "cm.webhook.subscribe", subscribed("orders/create", "https://original.example.com/old"), "executed", named);
    const unnamed = await subscription("orders/paid", "https://moved-too.example.com/new");
    await request(unscoped, "cm.webhook.subscribe", subscribed("orders/paid", "https://original-too.example.com/old"));
    await migrate();
    assert.equal(await flag(named), false, "the outcome names the subscription: it was the agent's whatever its address is now");
    assert.equal(await flag(unnamed), true, "without it, the topic and address are all there is to match, and they no longer agree");
  });

  test("an owner's subscription at the topic and address an agent once used stays true when the agent's own request names another subscription (the agent's was removed)", async () => {
    const address = "https://shared-address.example.com/hook";
    const agentsRemoved = randomUUIDv7();
    const owners = await subscription("orders/create", address);
    await request(unscoped, "cm.webhook.subscribe", subscribed("orders/create", address), "executed", agentsRemoved);
    const agentsOwn = await subscription("orders/paid", address);
    await request(unscoped, "cm.webhook.subscribe", subscribed("orders/paid", address), "executed", agentsOwn);
    await migrate();
    assert.equal(await flag(owners), true, "the outcome names another subscription, so the topic and address say nothing about this one");
    assert.equal(await flag(agentsOwn), false, "the subscription the outcome names is the agent's");
  });

  test("an executed agent update that names only uri changes nothing the update path reads, so the subscription stays true; callbackUrl and filter still make it false", async () => {
    const uriOnly = await subscription("orders/create", "https://uri-only.example.com/a");
    await request(unscoped, "cm.webhook.update", { id: uriOnly, body: { webhookSubscription: { uri: "https://uri-only.example.com/a" } } });
    const viaCallback = await subscription("orders/paid", "https://uri-only.example.com/b");
    await request(unscoped, "cm.webhook.update", { id: viaCallback, body: { webhookSubscription: { callbackUrl: "https://uri-only.example.com/b" } } });
    await migrate();
    assert.equal(await flag(uriOnly), true);
    assert.equal(await flag(viaCallback), false);
  });

  test("the bodies stored for the changed subscriptions' deliveries are emptied (they are made again, redacted, when sent); those of other subscriptions are kept", async () => {
    const hit = await subscription("orders/create", "https://body.example.com/hit");
    const keep = await subscription("orders/create", "https://body.example.com/keep");
    await request(unscoped, "cm.webhook.subscribe", subscribed("orders/create", "https://body.example.com/hit"));
    const outboxId = randomUUIDv7();
    await t.pool.query("insert into base.cm__outbox (org_id, id, topic, payload) values ($1,$2,'orders/create','{}')", [orgId, outboxId]);
    for (const [id, delivered] of [[hit, false], [hit, true], [keep, false]] as const) {
      const out = randomUUIDv7();
      await t.pool.query("insert into base.cm__outbox (org_id, id, topic, payload) values ($1,$2,'orders/create','{}')", [orgId, out]);
      await t.pool.query("insert into base.cm__webhook_deliveries (org_id, subscription_id, outbox_id, body, delivered_at) values ($1,$2,$3,'{\"email\":\"a@b.c\"}', $4)", [orgId, id, out, delivered ? new Date() : null]);
    }
    await migrate();
    const bodies = async (id: string) => (await t.pool.query("select body from base.cm__webhook_deliveries where org_id = $1 and subscription_id = $2", [orgId, id])).rows.map((r) => r.body);
    assert.deepEqual(await bodies(hit), [null, null]);
    assert.deepEqual(await bodies(keep), ['{"email":"a@b.c"}']);
  });

  test("the file can be run again", async () => {
    await migrate();
    await migrate();
  });
});
