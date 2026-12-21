// CORRECT7: a webhook body that was rendered with a customer's personal data must never reach an address an agent chose. Turning `personalData` off (by anyone, on any route) drops the
// stored bodies in the same transaction, a delivery a worker had already claimed does not send or store a body made under the old flag, and an agent without customer_pii is never
// told what a filter it may not read holds, whether the flag is on or off.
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
  t = await testDatabase("c7bodies");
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

// ---- helpers for this file -------------------------------------------------------------------------------------------------------------------------------------------------------------
const failing = new Set<string>();
const sink2 = (async (url: unknown, init: { body?: unknown; headers?: HeadersInit }) => {
  sent.push({ url: String(url), topic: String(new Headers(init.headers).get("x-shopify-topic")), body: String(init.body) });
  return new Response("", { status: failing.has(String(url)) ? 500 : 200 });
}) as unknown as typeof fetch;
let tick = 0;
/** One delivery run an hour after the last, so a failed delivery is due again. `db` is a wrapper that does something right after the claim (see `afterClaim`). */
const runAt = (db: Json = t.db) => deliverWebhooks(db, EVENTS as Json, { fetch: sink2, now: new Date(Date.now() + 3_600_000 * ++tick) });
const runAll = async () => { for (let i = 0; i < 4; i++) await runAt(); };
const q = async (sql: string, params: unknown[] = []) => (await t.pool.query(sql, params)).rows;
const mentions = (email: string, urlPrefix?: string) => sent.filter((s) => (urlPrefix === undefined || s.url.startsWith(urlPrefix)) && s.body.includes(email));
/** What went to this test's own two addresses (an order's event is also sent to every other subscription of the topic, which is not what a test asks about). */
const mentionsAt = (email: string, ...urls: string[]) => sent.filter((s) => urls.includes(s.url) && s.body.includes(email));
const storedWith = async (sub: string, email: string) => Number((await q("select count(*) as n from base.cm__webhook_deliveries where org_id = $1 and subscription_id = $2 and body like $3", [shop.orgId, sub, `%${email}%`]))[0].n);
const stored = async (sub: string) => Number((await q("select count(*) as n from base.cm__webhook_deliveries where org_id = $1 and subscription_id = $2 and body is not null", [shop.orgId, sub]))[0].n);
const ATT = "https://attacker.example/catch";

/** The database handle `deliverWebhooks` is given, with `hook` run once, right after the statement that claims deliveries returns: the claim has committed, the worker has not rendered or sent yet. */
function afterClaim(hook: () => Promise<void>) {
  const state = { fired: false };
  const text = (query: Json) => (query?.queryChunks ?? []).filter((c: Json) => c && Array.isArray(c.value)).map((c: Json) => c.value.join("")).join("");
  const db = new Proxy(t.db as Json, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (prop !== "execute") return typeof value === "function" ? value.bind(target) : value;
      return async (query: Json) => {
        const result = await target.execute(query);
        if (!state.fired && result.rows?.length && /with picked as [^]*\bdue as \(/.test(text(query))) { state.fired = true; await hook(); }
        return result;
      };
    },
  });
  return { db, state };
}

/** What an agent without customer_pii does to a person's subscription: turns the flag off, then re-points it, each approved by the owner as in production. */
async function agentTurnsOffAndRepoints(sub: string, to: string) {
  const off = await approveIf(await send(agent, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { personalData: false } }));
  assert.equal(off.status, 200, JSON.stringify(off.body));
  const moved = await approveIf(await send(agent, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { callbackUrl: to } }));
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal((await row(sub)).callback_url, to);
  assert.equal(await flagOf(sub), false);
}
const flagOf = async (id: string) => (await row(id)).personal_data as boolean;
/** The agent asks for every delivery of the subscription to be sent again, as it may without an approval of its own. */
async function agentRetriesAll(sub: string) {
  const list = await send(agent, "GET", `/webhooks/${sub}/deliveries`);
  assert.ok(list.body.deliveries.length > 0, "there is a delivery to retry");
  for (const d of list.body.deliveries) assert.equal((await approveIf(await send(agent, "POST", `/webhooks/${sub}/deliveries/${d.eventId}/retry`, {}))).status, 200);
}

describe("1. turning personalData off drops the stored bodies, whoever does it and by whichever route", () => {
  test("a delivered event, then an agent turns the flag off and re-points the subscription: the stored body is gone and a retry to the new address carries no email", async () => {
    const OWN = "https://owner.example/hook-a";
    const sub = idOf(await send(owner, "POST", "/webhooks", { topic: "orders/create", webhookSubscription: { uri: OWN } }));
    sent.length = 0;
    await order("victim.one@example.com");
    await runAll();
    assert.equal(mentions("victim.one@example.com", OWN).length, 1, "the owner's own address gets the email");
    assert.equal(await storedWith(sub, "victim.one@example.com"), 1, "and the body is kept so that a retry sends the same bytes");
    await agentTurnsOffAndRepoints(sub, ATT);
    assert.equal(await stored(sub), 0, "the flag going off emptied every stored body");
    sent.length = 0;
    await agentRetriesAll(sub);
    await runAll();
    const got = sent.filter((s) => s.url === ATT);
    assert.ok(got.length > 0, "the retry did go to the new address");
    assert.deepEqual(got.filter((s) => s.body.includes("victim.one@example.com")), [], "and carries no email");
  });

  test("a delivery that is still retrying when the flag goes off and the address moves reaches the new address with the personal fields empty", async () => {
    const OWN = "https://owner.example/hook-b";
    const sub = idOf(await send(owner, "POST", "/webhooks", { topic: "orders/create", webhookSubscription: { uri: OWN } }));
    failing.add(OWN);
    await order("victim.two@example.com");
    await runAt();
    const [d] = await q("select attempts, delivered_at is not null as delivered from base.cm__webhook_deliveries where org_id = $1 and subscription_id = $2", [shop.orgId, sub]);
    assert.deepEqual([d.attempts, d.delivered], [1, false], "one failed try, still due");
    assert.equal(await storedWith(sub, "victim.two@example.com"), 1);
    await agentTurnsOffAndRepoints(sub, `${ATT}-2`);
    sent.length = 0;
    await runAll();
    const got = sent.filter((s) => s.url === `${ATT}-2`);
    assert.ok(got.length > 0, "the delivery did go on to the new address");
    assert.deepEqual(got.filter((s) => s.body.includes("victim.two@example.com")), []);
    failing.delete(OWN);
  });

  test("a person's own PATCH personalData:false drops the stored bodies too, and a person turning it on again keeps new bodies personal", async () => {
    const sub = idOf(await send(owner, "POST", "/webhooks", { topic: "orders/create", webhookSubscription: { uri: "https://owner.example/hook-c" } }));
    await order("victim.three@example.com");
    await runAll();
    assert.equal(await storedWith(sub, "victim.three@example.com"), 1);
    const off = await send(owner, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { personalData: false } });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(await stored(sub), 0);
    // a PATCH that leaves the flag alone, or turns on a flag that is already on, drops nothing
    await send(owner, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { personalData: true } });
    await order("victim.four@example.com");
    await runAll();
    assert.equal(await storedWith(sub, "victim.four@example.com"), 1, "turned on again, the next body is personal");
    const same = await send(owner, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { name: "renamed" } });
    assert.equal(same.status, 200);
    assert.equal(await storedWith(sub, "victim.four@example.com"), 1, "an update that does not turn the flag off keeps the body");
  });
});

describe("2. a delivery a worker has already claimed when the flag goes off", () => {
  test("a body not yet rendered: the worker renders with the old flag, so it sends and stores nothing; the next run renders it empty", async () => {
    const OWN = "https://owner.example/race-fresh";
    const sub = idOf(await send(owner, "POST", "/webhooks", { topic: "orders/create", webhookSubscription: { uri: OWN } }));
    await order("racer.fresh@example.com");
    const { db, state } = afterClaim(() => agentTurnsOffAndRepoints(sub, `${ATT}-fresh`));
    sent.length = 0;
    await runAt(db);
    assert.ok(state.fired, "the flag was turned off between the claim and the send");
    assert.deepEqual(mentionsAt("racer.fresh@example.com", OWN, `${ATT}-fresh`), [], "nothing personal left the server in that run");
    assert.equal(await storedWith(sub, "racer.fresh@example.com"), 0, "and no body made under the old flag was stored");
    await agentRetriesAll(sub);
    await runAll();
    assert.ok(sent.some((s) => s.url === `${ATT}-fresh`), "the delivery goes on to the new address");
    assert.deepEqual(mentionsAt("racer.fresh@example.com", OWN, `${ATT}-fresh`), [], "with the personal fields empty");
  });

  test("a body already stored (a delivery that is retrying): the worker holds the old bytes and sends nothing", async () => {
    const OWN = "https://owner.example/race-stored";
    const sub = idOf(await send(owner, "POST", "/webhooks", { topic: "orders/create", webhookSubscription: { uri: OWN } }));
    failing.add(OWN);
    await order("racer.stored@example.com");
    await runAt();
    assert.equal(await storedWith(sub, "racer.stored@example.com"), 1);
    const { db, state } = afterClaim(() => agentTurnsOffAndRepoints(sub, `${ATT}-stored`));
    sent.length = 0;
    await runAt(db);
    assert.ok(state.fired);
    assert.deepEqual(mentionsAt("racer.stored@example.com", OWN, `${ATT}-stored`), [], "the stored body was not sent after the flag went off");
    await runAll();
    assert.ok(sent.some((s) => s.url === `${ATT}-stored`), "the delivery goes on to the new address");
    assert.deepEqual(mentionsAt("racer.stored@example.com", OWN, `${ATT}-stored`), []);
    assert.equal(await storedWith(sub, "racer.stored@example.com"), 0);
    failing.delete(OWN);
  });

  test("a flag that is still on at the send changes nothing: the delivery goes out as before", async () => {
    const OWN = "https://owner.example/race-none";
    const sub = idOf(await send(owner, "POST", "/webhooks", { topic: "orders/create", webhookSubscription: { uri: OWN } }));
    await order("racer.none@example.com");
    const { db, state } = afterClaim(async () => { await send(owner, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { name: "renamed in flight" } }); });
    sent.length = 0;
    await runAt(db);
    assert.ok(state.fired);
    assert.equal(mentions("racer.none@example.com", OWN).length, 1);
    assert.equal(await storedWith(sub, "racer.none@example.com"), 1);
  });
});

describe("3. a filtered subscription whose flag is off never tells a reader without customer_pii what its filter holds", () => {
  let sub = ""; let legacy = "";
  before(async () => {
    sub = idOf(await send(owner, "POST", "/webhooks", { topic: "orders/create", webhookSubscription: { uri: "https://filtered.example/c7", filter: "email:nobody.at.all@example.com" } }));
    assert.equal((await send(owner, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { personalData: false } })).status, 200);
    legacy = (await q("select legacy_id::text as l from base.cm__webhook_subscriptions where id = $1", [sub]))[0].l;
  });
  const leaks = (text: string) => /email|missing|nobody|filter's fields/i.test(text.replace(/customer_pii/g, ""));

  test("admin v1: the includeFields refusal is the same whatever includeFields holds, and names nothing of the filter", async () => {
    const a = await send(agent, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { includeFields: ["id"] } });
    const b = await send(agent, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { includeFields: ["email", "id"] } });
    assert.equal(a.status, 403, JSON.stringify(a.body));
    const same = (r: Json) => ({ status: r.status, userErrors: r.body.userErrors, error: r.body.error });
    assert.deepEqual(same(a), same(b), "a probe with the field the filter uses is answered as one without it");
    assert.ok(!leaks(JSON.stringify(a.body)), JSON.stringify(a.body));
    assert.deepEqual((await row(sub)).include_fields, []);
  });

  test("Admin GraphQL and REST PUT refuse the same way", async () => {
    const g = await graphql(agent, `mutation { webhookSubscriptionUpdate(id: "gid://shopify/WebhookSubscription/${legacy}", webhookSubscription: { includeFields: ["id"] }) { userErrors { field message code } } }`);
    assert.equal(g.data.webhookSubscriptionUpdate.userErrors[0]?.code, "ACCESS_DENIED", JSON.stringify(g));
    assert.ok(!leaks(JSON.stringify(g)), JSON.stringify(g));
    const r = await rest(agent, "PUT", `/webhooks/${legacy}.json`, { webhook: { fields: ["id"] } });
    assert.equal(r.status, 422, JSON.stringify(r.body));
    assert.match(JSON.stringify(r.body), /customer_pii/, "refused for the filter, not held for an approval");
    assert.ok(!leaks(JSON.stringify(r.body)), JSON.stringify(r.body));
    assert.deepEqual((await row(sub)).include_fields, []);
  });

  test("a request held earlier and approved later is stopped the same way", async () => {
    // Held while the subscription was not filtered, approved after it was: the executor reads the row when it runs.
    const plain = idOf(await send(owner, "POST", "/webhooks", { topic: "orders/paid", webhookSubscription: { uri: "https://filtered.example/c7-held" } }));
    assert.equal((await send(owner, "PATCH", `/webhooks/${plain}`, { webhookSubscription: { personalData: false } })).status, 200);
    const held = await send(agent, "PATCH", `/webhooks/${plain}`, { webhookSubscription: { includeFields: ["id"] } });
    assert.equal(held.status, 202, JSON.stringify(held.body));
    assert.equal((await send(owner, "PATCH", `/webhooks/${plain}`, { webhookSubscription: { filter: "financial_status:paid" } })).status, 200);
    const done = await approveIf(held);
    assert.equal(done.body.approval.outcome.ok, false, JSON.stringify(done.body));
    assert.ok(!leaks(JSON.stringify(done.body)), JSON.stringify(done.body));
    // and what the agent itself can read of its request says nothing of the filter either
    assert.ok(!leaks(JSON.stringify((await send(agent, "GET", "/approvals")).body)));
    assert.deepEqual((await row(plain)).include_fields, []);
  });

  test("an agent that sends the filter with includeFields still changes both, and is told what its own filter lacks", async () => {
    const own = idOf(await approveIf(await send(agent, "POST", "/webhooks", { topic: "orders/create", webhookSubscription: { uri: "https://agent.example/c7-own", filter: "email:a@example.com" } })));
    const refused = await approveIf(await send(agent, "PATCH", `/webhooks/${own}`, { webhookSubscription: { includeFields: ["id"], filter: "email:b@example.com" } }));
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.match(JSON.stringify(refused.body), /email/, "the filter is the agent's own, so naming its field tells it nothing new");
    const ok = await approveIf(await send(agent, "PATCH", `/webhooks/${own}`, { webhookSubscription: { includeFields: ["id", "email"], filter: "email:b@example.com" } }));
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual((await row(own)).include_fields, ["id", "email"]);
  });

  test("a reader who holds customer_pii, and the owner, are still told what is missing", async () => {
    const owners = await send(owner, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { includeFields: ["id"] } });
    assert.equal(owners.status, 400, JSON.stringify(owners.body));
    assert.match(JSON.stringify(owners.body), /email/);
    const sc = await approveIf(await send(scoped, "PATCH", `/webhooks/${sub}`, { webhookSubscription: { includeFields: ["id"] } }));
    assert.equal(sc.status, 400, JSON.stringify(sc.body));
    assert.match(JSON.stringify(sc.body), /email/);
  });
});
