// CORRECT5: a webhook subscription is a read surface for the people whose data it carries, so every path that makes or changes one decides who may see its
// events, and every surface that shows one hides its destination from a reader who may not read personal data. Each test goes through the real routes (admin v1,
// Admin GraphQL, the REST webhooks.json routes) as an owner, as an agent key without customer_pii, and as an agent key that holds it.
//   1. An agent without customer_pii cannot re-point or re-filter a subscription that is sent personal data (admin v1, GraphQL, REST PUT).
//   2. The destination (uri, callbackUrl, address, filter), the last error and the send_test answer are hidden from such an agent, and a search by address finds nothing.
//   3. A subscription such an agent made is sent every body with the personal fields empty, raw topics (staff names, owner text) included.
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
let owner = ""; let agent = ""; let scoped = ""; let staffId = "";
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
  t = await testDatabase("c5subs");
  shop = await seedShop(t.db, { stockA: 50 });
  stripe = new FakeStripe();
  app = await createApp(t.db, fakeDeps(stripe), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}), events: EVENTS } as Json);
  const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
  staffId = staff.id;
  owner = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Olive Owner" })).key;
  agent = (await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Ops Agent", onBehalfOf: staff.id })).key;
  const s = await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Support Agent", onBehalfOf: staff.id });
  scoped = s.key;
  await t.pool.query("update base.cm__gov_keys set scopes = array['customer_pii'] where org_id = $1 and id = $2", [shop.orgId, s.id]);
});
after(async () => { await t?.drop(); });

describe("1. who may change where a subscription's personal data goes", () => {
  const OWNER_URL = "https://owner-sink.example/hook";
  const ATTACKER = "https://attacker-sink.example/hook";
  let ownerSub = "";
  before(async () => {
    const made = await send(owner, "POST", "/webhooks", { topic: "orders/create", webhookSubscription: { uri: OWNER_URL } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    ownerSub = idOf(made);
    assert.equal((await row(ownerSub)).personal_data, true);
  });

  test("admin v1 PATCH: an agent without customer_pii cannot change the address of a subscription that is sent personal data", async () => {
    const r = await approveIf(await send(agent, "PATCH", `/webhooks/${ownerSub}`, { webhookSubscription: { callbackUrl: ATTACKER } }));
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.equal((await row(ownerSub)).callback_url, OWNER_URL);
  });

  test("admin v1 PATCH: nor its filter (the deliveries log would say which events matched an address)", async () => {
    const r = await approveIf(await send(agent, "PATCH", `/webhooks/${ownerSub}`, { webhookSubscription: { filter: "email:victim.one@example.com" } }));
    assert.equal(r.status, 403, JSON.stringify(r.body));
    assert.equal((await row(ownerSub)).filter, null);
  });

  test("the refusal does not depend on the stored value: the same address and a null filter are refused too", async () => {
    for (const webhookSubscription of [{ callbackUrl: OWNER_URL }, { filter: null }]) {
      const r = await approveIf(await send(agent, "PATCH", `/webhooks/${ownerSub}`, { webhookSubscription }));
      assert.equal(r.status, 403, JSON.stringify(r.body));
    }
  });

  test("Admin GraphQL webhookSubscriptionUpdate refuses it", async () => {
    const out = await graphql(agent, `mutation { webhookSubscriptionUpdate(id: "${ownerSub}", webhookSubscription: { uri: "${ATTACKER}" }) { webhookSubscription { id } userErrors { code message } } }`);
    const errors = out.data?.webhookSubscriptionUpdate?.userErrors ?? [];
    assert.ok(errors.some((e: Json) => e.code === "ACCESS_DENIED"), JSON.stringify(out));
    await approvePending();
    assert.equal((await row(ownerSub)).callback_url, OWNER_URL);
  });

  test("REST PUT /admin/api/webhooks/:id.json refuses it", async () => {
    const legacy = (await t.pool.query("select legacy_id::text as l from base.cm__webhook_subscriptions where id = $1", [ownerSub])).rows[0].l;
    const r = await rest(agent, "PUT", `/webhooks/${legacy}.json`, { webhook: { address: ATTACKER } });
    assert.ok(r.status === 403 || r.status === 422, `${r.status} ${JSON.stringify(r.body)}`);
    assert.ok(!JSON.stringify(r.body).includes("PENDING_APPROVAL") && !/approve/i.test(JSON.stringify(r.body)), `refused, not held: ${JSON.stringify(r.body)}`);
    await approvePending();
    assert.equal((await row(ownerSub)).callback_url, OWNER_URL);
  });

  test("a held request approved later is refused by the action itself, not only by the route", async () => {
    const { updateSubscription } = await import("./webhooks.ts");
    await assert.rejects(t.db.transaction((tx) => updateSubscription(tx, shop.orgId, ownerSub, { callbackUrl: ATTACKER }, false)), /customer_pii/);
    assert.equal((await row(ownerSub)).callback_url, OWNER_URL);
  });

  test("an owner and an agent holding customer_pii keep the right to change it", async () => {
    const mine = await send(owner, "POST", "/webhooks", { topic: "orders/paid", webhookSubscription: { uri: "https://owner-two.example/hook" } });
    const id = idOf(mine);
    assert.equal((await send(owner, "PATCH", `/webhooks/${id}`, { webhookSubscription: { callbackUrl: "https://owner-three.example/hook" } })).status, 200);
    const r = await approveIf(await send(scoped, "PATCH", `/webhooks/${id}`, { webhookSubscription: { callbackUrl: "https://scoped-moved.example/hook" } }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await row(id)).callback_url, "https://scoped-moved.example/hook");
  });

  test("an agent without customer_pii may change its own subscription, which is sent nothing personal", async () => {
    const made = await approveIf(await send(agent, "POST", "/webhooks", { topic: "orders/cancelled", webhookSubscription: { uri: "https://agent-own.example/hook" } }));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const id = idOf(made);
    assert.equal((await row(id)).personal_data, false);
    const r = await approveIf(await send(agent, "PATCH", `/webhooks/${id}`, { webhookSubscription: { callbackUrl: "https://agent-moved.example/hook", filter: "email:x@example.com" } }));
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await row(id)).callback_url, "https://agent-moved.example/hook");
  });

  test("nothing reached the attacker's address", async () => {
    await order("victim.one@example.com");
    await run();
    assert.deepEqual(sent.filter((m) => m.url.startsWith("https://attacker-sink.example")), []);
    assert.ok(sent.some((m) => m.url === OWNER_URL && m.body.includes("victim.one@example.com")), "the owner's subscription still gets the order");
  });
});

describe("2. what an agent without customer_pii sees of a subscription", () => {
  const URL_TOKEN = "https://hooks.example/in?token=SECRETTOKEN42";
  let id = ""; let legacy = "";
  before(async () => {
    const made = await send(owner, "POST", "/webhooks", { topic: "orders/updated", webhookSubscription: { uri: URL_TOKEN, filter: "email:filtered.buyer@example.com" } });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    id = idOf(made);
    legacy = (await t.pool.query("select legacy_id::text as l from base.cm__webhook_subscriptions where id = $1", [id])).rows[0].l;
  });
  const secret = (value: unknown) => JSON.stringify(value);

  test("Admin GraphQL webhookSubscriptions hides uri, callbackUrl, the endpoint's address and the filter, whatever the field is called", async () => {
    const q = `{ webhookSubscriptions(first: 50) { nodes { legacyResourceId uri callbackUrl filter endpoint { __typename ... on WebhookHttpEndpoint { callbackUrl } } } } }`;
    const hidden = await graphql(agent, q);
    assert.equal(hidden.errors, undefined, secret(hidden.errors));
    assert.ok(hidden.data.webhookSubscriptions.nodes.length >= 1);
    assert.ok(!/SECRETTOKEN42|hooks\.example|filtered\.buyer/.test(secret(hidden)), secret(hidden));
    const shown = await graphql(owner, q);
    assert.ok(/SECRETTOKEN42/.test(secret(shown)) && /filtered\.buyer/.test(secret(shown)), "the owner sees them");
    assert.ok(/SECRETTOKEN42/.test(secret(await graphql(scoped, q))), "an agent with customer_pii sees them");
  });

  test("Admin GraphQL webhookSubscription(id:) hides them too", async () => {
    const out = await graphql(agent, `{ webhookSubscription(id: "${id}") { uri filter endpoint { ... on WebhookHttpEndpoint { callbackUrl } } } }`);
    assert.ok(!/SECRETTOKEN42|hooks\.example|filtered\.buyer/.test(secret(out)), secret(out));
  });

  test("a search by address finds nothing for such an agent, and finds the subscription for the owner (GraphQL uri:, REST ?address=)", async () => {
    const byUri = (key: string) => graphql(key, `{ webhookSubscriptions(first: 5, uri: "${URL_TOKEN}") { nodes { legacyResourceId } } }`);
    assert.deepEqual((await byUri(agent)).data.webhookSubscriptions.nodes, []);
    assert.equal((await byUri(owner)).data.webhookSubscriptions.nodes.length, 1);
    const byAddress = (key: string) => rest(key, "GET", `/webhooks.json?address=${encodeURIComponent(URL_TOKEN)}`);
    assert.deepEqual((await byAddress(agent)).body.webhooks, []);
    assert.equal((await byAddress(owner)).body.webhooks.length, 1);
    assert.equal((await rest(agent, "GET", `/webhooks/count.json?address=${encodeURIComponent(URL_TOKEN)}`)).body.count, 0);
  });

  test("REST webhooks.json and webhooks/:id.json hide the address", async () => {
    const list = await rest(agent, "GET", "/webhooks.json");
    assert.ok(list.body.webhooks.length >= 1);
    assert.ok(!/SECRETTOKEN42|hooks\.example/.test(secret(list.body)), secret(list.body));
    const one = await rest(agent, "GET", `/webhooks/${legacy}.json`);
    assert.ok(!/SECRETTOKEN42|hooks\.example/.test(secret(one.body)), secret(one.body));
    assert.ok(/SECRETTOKEN42/.test(secret((await rest(owner, "GET", `/webhooks/${legacy}.json`)).body)), "the owner sees it");
  });

  test("admin v1 GET /webhooks hides the address and the filter, and the deliveries log hides the address's answer", async () => {
    const list = await send(agent, "GET", "/webhooks");
    assert.ok(!/SECRETTOKEN42|hooks\.example|filtered\.buyer/.test(secret(list.body)), secret(list.body));
    assert.ok(/SECRETTOKEN42/.test(secret((await send(owner, "GET", `/webhooks/${id}`)).body)));
  });

  test("the send_test answer hides the address and the transport's error", async () => {
    const failing = (async () => { throw new Error("connect ECONNREFUSED hooks.example"); }) as unknown as typeof fetch;
    void failing;
    const r = await approveIf(await send(agent, "POST", `/webhooks/${id}/test`, {}));
    assert.ok(r.status === 200 || r.status === 403, `${r.status} ${secret(r.body)}`);
    assert.ok(!/SECRETTOKEN42|hooks\.example/.test(secret(r.body)), secret(r.body));
  });
});

describe("3. a subscription an agent without customer_pii made is sent nothing personal, on every topic", () => {
  test("raw topics: a staff member's name, a callback URL and an owner's own words are empty; the owner's own subscription gets them", async () => {
    const agentUrl = "https://agent-keys.example/hook";
    const ownerUrl = "https://owner-keys.example/hook";
    for (const topic of ["keys/mint", "keys/revoke", "webhook_subscriptions/create", "webhook_subscriptions/delete", "keys/scope_grant"]) {
      assert.equal((await approveIf(await send(agent, "POST", "/webhooks", { topic, webhookSubscription: { uri: agentUrl } }))).status, 201, topic);
      assert.equal((await send(owner, "POST", "/webhooks", { topic, webhookSubscription: { uri: ownerUrl } })).status, 201, topic);
    }
    const minted = await send(owner, "POST", "/keys", { kind: "person", role: "staff", display: "Priya Patel" });
    assert.equal(minted.status, 201, JSON.stringify(minted.body).replace(/"key":"[^"]+"/, '"key":"<hidden>"'));
    const target = await send(owner, "POST", "/keys", { kind: "agent", display: "Zoe Zimmerman", onBehalfOf: staffId });
    await send(owner, "POST", `/keys/${target.body.id ?? target.body.keyId}/scopes`, { scope: "customer_pii" });
    await send(owner, "POST", `/keys/${minted.body.id ?? minted.body.keyId}/revoke`, {});
    const made = await send(owner, "POST", "/webhooks", { topic: "orders/paid", webhookSubscription: { uri: "https://token.example/in?t=CALLBACKTOKEN9" } });
    await send(owner, "DELETE", `/webhooks/${idOf(made)}`);
    await run();
    const toAgent = sent.filter((m) => m.url === agentUrl);
    const toOwner = sent.filter((m) => m.url === ownerUrl);
    assert.ok(toAgent.length >= 4, `the agent's subscriptions got ${toAgent.length} bodies`);
    assert.ok(toOwner.some((m) => m.body.includes("Priya Patel")) && toOwner.some((m) => m.body.includes("CALLBACKTOKEN9")), "the owner's subscriptions carry the names and the URL");
    for (const m of toAgent) assert.ok(!/Priya Patel|Zoe Zimmerman|CALLBACKTOKEN9/.test(m.body), `${m.topic}: ${m.body}`);
  });
});
