// Agent keys and customer personal data: an agent's reads come back with no email, name, phone or address unless an owner granted its key the
// customer_pii scope (cm.key.scope_grant, level 1, owner only). Staff and owner keys and the shared token keep their access. Real app, real Postgres.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Hono } from "hono";
import { operatorManifest } from "../events/manifest.ts";
import { ACTIONS } from "./actions.ts";
import type { Credential } from "./auth.ts";
import { createKey } from "./keys.ts";
import { personalDataGuard, redactPersonal } from "./pii.ts";
import { DEFAULT_RULES } from "./policy.ts";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { buildExecutors } from "./executors.ts";

type Json = any;
const PII = /ada@example\.com|Ada|Lovelace|\+1 555 0100|12 Analytical St/;

test("checkout marketing labels and attributed quotes are private in a scoped operator read", () => {
  const copy = { type: "quote_card", quote: "A personal story", attribution: "A customer" };
  assert.deepEqual(redactPersonal({ blocks: [{ variants: [{ block: copy }] }], emailMarketingLabel: "Email", smsMarketingLabel: "Text" }), {
    blocks: [{ variants: [{ block: { type: "quote_card", quote: null, attribution: null } }] }],
    emailMarketingLabel: null, smsMarketingLabel: null,
  });
});

test("a manifest response that includes customer data still redacts it", async () => {
  const app = new Hono<{ Variables: { credential: Credential } }>();
  app.use("*", async (c, next) => {
    c.set("credential", { actor: { kind: "agent", role: "staff", id: "agent", display: "Test agent", orgId: "test" }, scopes: [], sharedToken: false });
    await next();
  });
  app.use("*", personalDataGuard);
  const path = "/admin/v1/orgs/01935373-88af-7000-a000-000000000001/manifest/operator";
  app.get(path, c => c.json({ ...operatorManifest("/admin/v1/orgs/{orgId}"), customer: { note: "Private note" } }));
  const response = await app.request(path);
  assert.equal((await response.json()).customer.note, null);
});

test("only the named schema reads are exempt from personal data redaction", async () => {
  const app = new Hono<{ Variables: { credential: Credential } }>();
  app.use("*", async (c, next) => {
    c.set("credential", { actor: { id: "agent", kind: "agent", role: "agent", orgId: "sample", display: "Sampler" }, sharedToken: false, scopes: [] });
    await next();
  });
  app.use("*", personalDataGuard);
  // Every stub answer is marked as the engine's own document, as the real manifest and catalogue routes mark theirs: only the route and method decide here.
  app.all("*", (c) => {
    const response = c.json({ note: "Sample note" });
    c.set("engineDocumentResponse" as never, response as never);
    return response;
  });
  for (const [method, path, expected] of [
    ["GET", "/manifest/actions", "Sample note"],
    ["GET", "/manifest/operator", "Sample note"],
    ["GET", "/events/catalogue", "Sample note"],
    ["GET", "/manifest/future", null],
    ["GET", "/events/catalogue/archive", null],
    ["POST", "/manifest/actions", null],
  ] as const) {
    const res = await app.request(`/admin/v1/orgs/sample${path}`, { method });
    assert.deepEqual(await res.json(), { note: expected }, `${method} ${path}`);
  }
});

describe("customer personal data and agent keys", () => {
  let s: MockShop;
  let owner: string; let staff: string; let agent: string; let agentId: string; let orderRef: string;
  const as = async (key: string, method: string, path: string, body?: unknown) => {
    const res = await s.app.request(`/admin/v1/orgs/${s.orgId}${path}`, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, json: (() => { try { return JSON.parse(text); } catch { return undefined; } })() as Json, headers: res.headers };
  };

  before(async () => {
    s = await mockShop("pii");
    const o = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "owner", display: "Olive" });
    const st = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Sam" });
    const ag = await createKey(s.db, { orgId: s.orgId, kind: "agent", display: "Bot", onBehalfOf: st.id });
    [owner, staff, agent, agentId] = [o.key, st.key, ag.key, ag.id];
    await s.ok("POST", "/customers", { email: "ada@example.com", firstName: "Ada", lastName: "Lovelace", phone: "+1 555 0100" }, 201);
    const made = await s.ok("POST", "/orders/import", {
      sourceIdentifier: "pii-1", email: "ada@example.com", phone: "+1 555 0100", currency: "CAD", processedAt: "2026-01-02T03:04:05Z", financialStatus: "PAID",
      lineItems: [{ title: "Mug", quantity: 1, priceMinor: 1000 }], totalMinor: 1000,
    }, 201);
    orderRef = String(made.order?.id ?? made.id ?? made.orderId);
  });
  after(async () => { await s.dropAll(); });

  test("the grant is registered, not money, level 1, and has an executor", () => {
    assert.equal(ACTIONS["cm.key.scope_grant"].movesMoney, false);
    assert.equal(DEFAULT_RULES["cm.key.scope_grant"].level, 1);
    assert.equal(typeof buildExecutors({})["cm.key.scope_grant"], "function");
  });

  test("an agent without the scope reads customers and orders with the personal fields empty; staff, the owner and the shared token see them", async () => {
    for (const [path, name] of [["/customers", "customer list"], ["/customers?email=ada@example.com", "customer by email"], ["/orders", "order list"], [`/orders/${orderRef}`, "order"]] as const) {
      const bot = await as(agent, "GET", path);
      assert.equal(bot.status, 200, `${name}: ${bot.text.slice(0, 200)}`);
      assert.equal(PII.test(bot.text), false, `${name} leaks: ${bot.text.slice(0, 400)}`);
      assert.equal(bot.headers.get("x-archway-pii"), "redacted");
      for (const [who, key] of [["staff", staff], ["owner", owner]] as const) {
        const person = await as(key, "GET", path);
        assert.equal(PII.test(person.text), true, `${who} sees the ${name}`);
        assert.equal(person.headers.get("x-archway-pii"), null);
      }
      assert.equal(PII.test((await s.admin("GET", path)).json ? JSON.stringify((await s.admin("GET", path)).json) : ""), true, `the shared token sees the ${name}`);
    }
    assert.equal((await as(agent, "GET", "/customers")).json.customers.length, 1, "the rows are still there, only the personal fields are empty");
  });

  test("the manifests and the event catalogue describe the engine, not a customer: an agent without the scope gets them whole, with the schema's own `note` and `email` properties", async () => {
    for (const path of ["/manifest/operator", "/manifest/actions", "/events/catalogue"]) {
      const bot = await as(agent, "GET", path);
      const person = await as(owner, "GET", path);
      assert.equal(bot.status, 200, path);
      assert.equal(bot.headers.get("x-archway-pii"), null, `${path} is not marked redacted`);
      assert.deepEqual(bot.json, person.json, `${path} is the same for an agent and a person`);
    }
    const operator = (await as(agent, "GET", "/manifest/operator")).json;
    const hold = operator.writes.find((w: Json) => w.action === "cm.order.release_hold");
    assert.deepEqual(hold.inputSchema.properties.note, { type: "string" });
  });

  test("an agent without the scope does not get the order's checkout session id, which is the key to the receipt page (REV-04)", async () => {
    const session = (await s.admin("GET", `/orders/${orderRef}`)).json.order.stripe.checkoutSessionId as string;
    assert.ok(session, "the order has a checkout session id");
    const bot = await as(agent, "GET", `/orders/${orderRef}`);
    assert.equal(bot.json.order.stripe.checkoutSessionId, null, "the agent's order has no receipt key");
    assert.equal((await as(staff, "GET", `/orders/${orderRef}`)).json.order.stripe.checkoutSessionId, session, "staff keep it");
  });

  test("an agent without the scope gets no refund reason from GET /orders/:n, which is free text staff wrote about a customer; staff and the owner keep it, and the other refund fields stay", async () => {
    const REASON = "Ada Lovelace phoned about the chipped mug";
    const made = await s.ok("POST", "/orders/import", {
      sourceIdentifier: "pii-refund", email: "ada@example.com", currency: "CAD", processedAt: "2026-01-03T03:04:05Z", financialStatus: "PAID",
      lineItems: [{ title: "Mug", quantity: 1, priceMinor: 1000 }], totalMinor: 1000, refunds: [{ sourceId: "r1", amountMinor: 250, note: REASON }],
    }, 201);
    const ref = String(made.order?.id ?? made.id ?? made.orderId);
    const bot = await as(agent, "GET", `/orders/${ref}`);
    assert.equal(bot.status, 200, bot.text.slice(0, 200));
    assert.equal(bot.text.includes("chipped mug"), false, `the agent's order leaks the refund reason: ${bot.text.slice(0, 600)}`);
    assert.equal(bot.json.refunds[0].reason, null);
    assert.equal(bot.json.refunds[0].amountMinor, "250", "the money fields stay");
    for (const [who, key] of [["staff", staff], ["owner", owner]] as const) assert.equal((await as(key, "GET", `/orders/${ref}`)).json.refunds[0].reason, REASON, who);
    assert.equal((await s.admin("GET", `/orders/${ref}`)).json.refunds[0].reason, REASON, "the shared token keeps it");
    // A dispute's `reason` is Stripe's enumerated code, not a person's words: it is not redacted.
  });

  test("an agent cannot take the customer export without the scope", async () => {
    assert.equal((await as(agent, "GET", "/customers/export.csv")).status, 403);
    assert.equal((await as(staff, "GET", "/customers/export.csv")).status, 200);
  });

  test("only an owner can grant the scope: an agent or staff asking is refused and nothing changes", async () => {
    for (const key of [agent, staff]) {
      const r = await as(key, "POST", `/keys/${agentId}/scopes`, { scope: "customer_pii" });
      assert.equal(r.status, 403, r.text);
    }
    assert.deepEqual((await s.one<{ scopes: string[] }>("select scopes from base.cm__gov_keys where id = $1", [agentId])).scopes, []);
    assert.equal((await as(owner, "POST", `/keys/${agentId}/scopes`, { scope: "everything" })).status, 400);
    assert.equal((await as(owner, "POST", `/keys/${(await s.one<{ id: string }>("select id from base.cm__gov_keys where kind = 'person' limit 1")).id}/scopes`, { scope: "customer_pii" })).status, 400, "only an agent key takes a scope");
  });

  test("an owner grants it: the agent then sees the data, the grant is a receipt and an outbox event, and a second grant changes nothing", async () => {
    const granted = await as(owner, "POST", `/keys/${agentId}/scopes`, { scope: "customer_pii" });
    assert.equal(granted.status, 200, granted.text);
    assert.deepEqual((await s.one<{ scopes: string[] }>("select scopes from base.cm__gov_keys where id = $1", [agentId])).scopes, ["customer_pii"]);
    assert.ok((await s.topics()).includes("keys/scope_grant"));
    const [req] = await s.t_pool_rows("select level, status, approval from base.cm__gov_requests where action = 'cm.key.scope_grant'");
    assert.deepEqual([req.level, req.status], [1, "executed"]);
    for (const path of ["/customers", `/orders/${orderRef}`]) assert.equal(PII.test((await as(agent, "GET", path)).text), true, path);
    assert.equal((await as(agent, "GET", "/customers/export.csv")).status, 200);
    assert.equal((await as(owner, "POST", `/keys/${agentId}/scopes`, { scope: "customer_pii" })).status, 200);
    assert.deepEqual((await s.one<{ scopes: string[] }>("select scopes from base.cm__gov_keys where id = $1", [agentId])).scopes, ["customer_pii"]);
  });
});
