// CORRECT6: the personal-data flag of a webhook subscription is visible to the people who may read personal data, a person can turn it on, an approval says what it means,
// and a refusal or a delivery status never tells a reader who may not see a subscription's filter what the filter holds.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { createKey } from "../governance/keys.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { deliverWebhooks } from "./webhooks.ts";

type Json = any;
let t: Awaited<ReturnType<typeof testDatabase>>;
let app: Json; let shop: Shop; let stripe: FakeStripe;
let owner = ""; let agent = ""; let scoped = ""; let staffId = ""; let staffKey = "";
const EVENTS = { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false };
const sent: { url: string; topic: string; body: string }[] = [];
const sink = (async (url: unknown, init: { body?: unknown; headers?: HeadersInit }) => {
  sent.push({ url: String(url), topic: String(new Headers(init.headers).get("x-shopify-topic")), body: String(init.body) });
  return new Response("", { status: 200 });
}) as unknown as typeof fetch;
const run = async () => { for (let i = 0; i < 3; i++) await deliverWebhooks(t.db, EVENTS as Json, { fetch: sink, now: new Date(Date.now() + 60_000 * (i + 1)) }); };

const send = (key: string, method: string, path: string, body?: unknown) => app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
  method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": randomUUID() }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
}).then(async (r: Response) => ({ status: r.status, body: JSON.parse(await r.text()) as Json }));
/** An agent's request that governance holds is approved by the owner, as it is in production. */
const approveIf = async (r: { status: number; body: Json }) => {
  if (r.status !== 202) return r;
  const a = await send(owner, "POST", `/approvals/${r.body.requestId}/approve`, {});
  return a.body.result ? { status: a.body.result.status, body: a.body.result.body } : a;
};
/** Whatever an agent's request left held, the owner approves, as it would; what the agent asked for then happens or does not. */
const approvePending = async () => {
  for (const r of (await t.pool.query("select id from base.cm__gov_requests where org_id = $1 and status = 'pending'", [shop.orgId])).rows) await send(owner, "POST", `/approvals/${r.id}/approve`, {});
};
const graphql = (key: string, query: string) => app.request("/admin/api/2026-10/graphql.json", {
  method: "POST", headers: { "x-shopify-access-token": key, "content-type": "application/json" }, body: JSON.stringify({ query }),
}).then(async (r: Response) => JSON.parse(await r.text()) as Json);
const rest = (key: string, method: string, path: string, body?: unknown) => app.request(`/admin/api/2026-10${path}`, {
  method, headers: { "x-shopify-access-token": key, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
}).then(async (r: Response) => ({ status: r.status, body: JSON.parse(await r.text()) as Json }));
const row = async (id: string) => (await t.pool.query("select callback_url, filter, include_fields, personal_data from base.cm__webhook_subscriptions where org_id = $1 and id = $2", [shop.orgId, id])).rows[0];
const idOf = (made: { body: Json }) => made.body.webhookSubscription.uuid as string;

let n = 0;
async function order(email: string) {
  const co = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], email);
  assert.equal((await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: co.checkout.id, orgId: shop.orgId, sessionId: co.sessionId, amountTotal: Number(co.checkout.totalMinor), email, paymentIntent: `pi_c5_${++n}` })))).status, 200);
}

before(async () => {
  setLogSink(() => {});
  t = await testDatabase("c6flag");
  shop = await seedShop(t.db, { stockA: 50 });
  stripe = new FakeStripe();
  app = await createApp(t.db, fakeDeps(stripe), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}), events: EVENTS } as Json);
  const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
  staffId = staff.id;
  staffKey = staff.key;
  owner = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" })).key;
  agent = (await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Ops Agent", onBehalfOf: staff.id })).key;
  const s = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Support Agent", onBehalfOf: staff.id });
  scoped = s.key;
  await t.pool.query("update base.cm__gov_keys set scopes = array['customer_pii'] where org_id = $1 and id = $2", [shop.orgId, s.id]);
});
after(async () => { await t?.drop(); });


const flagOf = async (id: string) => (await row(id)).personal_data as boolean;
const viewOf = async (key: string, id: string) => (await send(key, "GET", `/webhooks/${id}`)).body.webhookSubscription as Json;

describe("1. an agent's subscribe is approved knowing what it means, and the flag shows to readers who may read personal data", () => {
  let agentSub = ""; let ownerSub = ""; let legacy = "";
  before(async () => {
    const held = await send(agent, "POST", "/webhooks", { topic: "orders/create", webhookSubscription: { uri: "https://agent-sink.example/o" } });
    assert.equal(held.status, 202, JSON.stringify(held.body));
    assert.match(held.body.reason, /personal data/i);
    assert.match(held.body.reason, /removed/);
    const [pending] = (await t.pool.query("select reason from base.cm__gov_requests where org_id = $1 and id = $2", [shop.orgId, held.body.requestId])).rows;
    assert.match(pending.reason, /personal data.*removed|removed.*personal data/i, "the approval the owner is shown says it too");
    agentSub = idOf(await approveIf(held));
    ownerSub = idOf(await send(owner, "POST", "/webhooks", { topic: "orders/paid", webhookSubscription: { uri: "https://owner-sink.example/o" } }));
    legacy = (await t.pool.query("select legacy_id::text as l from base.cm__webhook_subscriptions where id = $1", [agentSub])).rows[0].l;
  });

  test("a person who reads the subscription sees personalData: false on the agent's and true on the owner's; an agent without customer_pii sees no such field; one with it sees it", async () => {
    assert.equal(await flagOf(agentSub), false);
    assert.equal((await viewOf(owner, agentSub)).personalData, false);
    assert.equal((await viewOf(owner, ownerSub)).personalData, true);
    assert.equal((await viewOf(staffKey, agentSub)).personalData, false);
    assert.equal((await viewOf(scoped, agentSub)).personalData, false);
    assert.ok(!("personalData" in (await viewOf(agent, agentSub))), JSON.stringify(await viewOf(agent, agentSub)));
    const list = (key: string) => send(key, "GET", "/webhooks").then((r: Json) => r.body.webhookSubscriptions as Json[]);
    assert.deepEqual((await list(owner)).map((s: Json) => s.personalData).sort(), [false, true]);
    assert.ok((await list(agent)).every((s: Json) => !("personalData" in s)));
  });

  test("REST webhooks.json shows personal_data to such a reader and not to an agent without customer_pii", async () => {
    const one = (key: string) => rest(key, "GET", `/webhooks/${legacy}.json`).then((r: Json) => r.body.webhook as Json);
    assert.equal((await one(owner)).personal_data, false);
    assert.equal((await one(scoped)).personal_data, false);
    assert.ok(!("personal_data" in (await one(agent))), JSON.stringify(await one(agent)));
    const list = (await rest(owner, "GET", "/webhooks.json")).body.webhooks as Json[];
    assert.ok(list.every((w: Json) => typeof w.personal_data === "boolean"));
  });
});

describe("2. a person turns the flag on; an agent cannot", () => {
  let sub = "";
  before(async () => {
    await t.pool.query("delete from base.cm__webhook_deliveries where org_id = $1", [shop.orgId]);
    await t.pool.query("delete from base.cm__webhook_subscriptions where org_id = $1", [shop.orgId]);
    sub = idOf(await approveIf(await send(agent, "POST", "/webhooks", { topic: "orders/create", webhookSubscription: { uri: "https://flagged.example/o" } })));
    assert.equal(await flagOf(sub), false);
  });

  test("neither an agent without customer_pii nor one that holds it can turn it on, by the route; the answer says only a person may", async () => {
    for (const key of [agent, scoped]) {
      const r = await send(key, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { personalData: true } });
      assert.equal(r.status, 403, JSON.stringify(r.body));
      assert.match(JSON.stringify(r.body), /Only a person may turn on personal data/);
    }
    assert.equal(await flagOf(sub), false);
  });

  test("a value that is not true or false is refused", async () => {
    const r = await send(owner, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { personalData: "yes" } });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(await flagOf(sub), false);
  });

  test("the owner turns it on, the answer and the view show it, and the next order's body carries the buyer's email; a staff person can turn it off and on again", async () => {
    const on = await send(owner, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { personalData: true } });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    assert.equal(on.body.webhookSubscription.personalData, true);
    assert.equal(await flagOf(sub), true);
    sent.length = 0;
    await order("buyer.flag.on@example.com");
    await run();
    assert.deepEqual(sent.filter((s) => s.url === "https://flagged.example/o" && s.topic === "orders/create").map((s) => s.body.includes("buyer.flag.on@example.com")), [true]);
    const off = await approveIf(await send(staffKey, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { personalData: false } }));
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(await flagOf(sub), false);
    sent.length = 0;
    await order("buyer.flag.off@example.com");
    await run();
    assert.deepEqual(sent.filter((s) => s.url === "https://flagged.example/o" && s.topic === "orders/create").map((s) => s.body.includes("buyer.flag.off@example.com")), [false]);
    assert.equal((await approveIf(await send(staffKey, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { personalData: true } }))).status, 200);
    assert.equal(await flagOf(sub), true);
  });

  test("once a person has turned it on, an agent without customer_pii cannot re-point it", async () => {
    assert.equal(await flagOf(sub), true);
    const refused = await send(agent, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { callbackUrl: "https://elsewhere.example/o" } });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
    assert.equal((await row(sub)).callback_url, "https://flagged.example/o");
  });
});

describe("3. what a refusal and a delivery status tell a reader who may not see the filter", () => {
  let sub = "";
  before(async () => {
    await t.pool.query("delete from base.cm__webhook_deliveries where org_id = $1", [shop.orgId]);
    await t.pool.query("delete from base.cm__webhook_subscriptions where org_id = $1", [shop.orgId]);
    sub = idOf(await send(owner, "POST", "/webhooks", { topic: "orders/create", webhookSubscription: { uri: "https://filtered.example/o", filter: "email:nobody.at.all@example.com" } }));
  });

  test("an includeFields change that would not hold the filter's fields is refused for the filter, never with the fields' names", async () => {
    const r = await send(agent, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { includeFields: ["id"] } });
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.ok(!/email|missing|nobody/i.test(JSON.stringify(r.body).replace(/customer_pii/g, "")), JSON.stringify(r.body));
    assert.deepEqual((await row(sub)).include_fields, []);
    // the owner, who may see the filter, is told what is missing
    const owners = await send(owner, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { includeFields: ["id"] } });
    assert.equal(owners.status, 400);
    assert.match(JSON.stringify(owners.body), /email/);
  });

  test("a delivery the filter held back is 'filtered' for a reader who may see the filter and 'pending' for one who may not, with no attempt counted", async () => {
    await order("buyer.filter@example.com");
    await run();
    const log = (key: string) => send(key, "GET", `/webhooks/${sub}/deliveries`).then((r: Json) => r.body.deliveries as Json[]);
    const mine = await log(owner);
    assert.deepEqual(mine.map((d: Json) => d.status), ["filtered"]);
    const theirs = await log(agent);
    assert.deepEqual(theirs.map((d: Json) => [d.status, d.attempts]), [["pending", 0]]);
    assert.deepEqual((await log(scoped)).map((d: Json) => d.status), ["filtered"], "an agent with customer_pii sees what a person sees");
  });
});
