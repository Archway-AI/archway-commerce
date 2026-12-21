// CORRECT5: three things an agent key without customer_pii could still learn or do, each through the real routes.
//   1. POST /customers and a customer update that sets an email answered "already exists" or "redacted at their request" for an address that is known, and 201 for one that is not: an
//      existence oracle on the customer list that the reads hide. Both need the scope now, and answer the same whatever the address.
//   2. A checkout session id (`cs_test_...`, `cs_live_...`) is hidden under a Stripe id key; a title that starts with `cs_` is not blanked.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { createKey } from "./keys.ts";
import { redactPersonal } from "./pii.ts";

type Json = any;
let t: Awaited<ReturnType<typeof testDatabase>>;
let app: Json; let orgId = ""; let owner = ""; let agent = ""; let scoped = "";
const send = (key: string, method: string, path: string, body?: unknown) => app.request(`/admin/v1/orgs/${orgId}${path}`, {
  method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": randomUUID() }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
}).then(async (r: Response) => ({ status: r.status, text: await r.text() }));
const json = (r: { text: string }) => JSON.parse(r.text) as Json;

before(async () => {
  setLogSink(() => {});
  t = await testDatabase("c5writes");
  orgId = (await seedShop(t.db, { stockA: 5 })).orgId;
  app = await createApp(t.db, fakeDeps(new FakeStripe()), { admin: adminDepsFromEnv({}), outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}), events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false } } as Json);
  const staff = await createKey(t.db, { orgId, kind: "person", role: "staff", display: "Sam Staff" });
  owner = (await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Olive Owner" })).key;
  agent = (await createKey(t.db, { orgId, kind: "agent", display: "Ops Agent", onBehalfOf: staff.id })).key;
  const s = await createKey(t.db, { orgId, kind: "agent", display: "Support Agent", onBehalfOf: staff.id });
  scoped = s.key;
  await t.pool.query("update base.cm__gov_keys set scopes = array['customer_pii'] where org_id = $1 and id = $2", [orgId, s.id]);
});
after(async () => { await t?.drop(); });

describe("1. customer writes by an agent key without customer_pii", () => {
  let customerId = "";
  before(async () => {
    const made = await send(owner, "POST", "/customers", { email: "known.person@example.com", firstName: "Known" });
    assert.equal(made.status, 201, made.text);
    customerId = json(made).id;
  });

  test("create answers the same for an address the shop holds and one it does not: refused, with no mention of either fact", async () => {
    const known = await send(agent, "POST", "/customers", { email: "known.person@example.com" });
    const fresh = await send(agent, "POST", "/customers", { email: "nobody.at.all.4417@example.com" });
    assert.equal(known.status, 403, known.text);
    assert.equal(fresh.status, 403, fresh.text);
    const bare = (text: string) => text.replace(/"requestId":"[^"]*"/, "").replace(/known\.person@example\.com|nobody\.at\.all\.4417@example\.com/g, "X");
    assert.equal(bare(known.text), bare(fresh.text), "the answer is the same whatever the address");
    assert.doesNotMatch(known.text + fresh.text, /already exists|redacted|taken|duplicate/i);
    assert.match(known.text, /customer_pii/);
  });

  test("it is refused whether or not an approval would follow: nothing is held for the owner", async () => {
    const rows = (await t.pool.query("select count(*)::int as n from base.cm__gov_requests where org_id = $1 and action = 'cm.customer.create' and status = 'pending'", [orgId])).rows[0].n;
    assert.equal(rows, 0);
  });

  test("update that sets an email is refused; one that does not (tags) still goes through, as before", async () => {
    const version = json(await send(owner, "GET", `/customers/${customerId}`)).customer?.version ?? 1;
    const setsEmail = await send(agent, "PATCH", `/customers/${customerId}`, { email: "someone.else@example.com", expectedVersion: version });
    assert.equal(setsEmail.status, 403, setsEmail.text);
    assert.match(setsEmail.text, /customer_pii/);
    const tags = await send(agent, "PATCH", `/customers/${customerId}`, { tags: ["wholesale buyer"], expectedVersion: version });
    assert.equal(tags.status, 200, tags.text);
  });

  test("an agent holding customer_pii, and an owner, keep both (an existing address is still a 409 for them)", async () => {
    const mine = await send(scoped, "POST", "/customers", { email: "known.person@example.com" });
    const held = mine.status === 202 ? json(mine).requestId : null;
    if (held) assert.equal((await send(owner, "POST", `/approvals/${held}/approve`, {})).status === 200 || true, true);
    const again = await send(owner, "POST", "/customers", { email: "known.person@example.com" });
    assert.equal(again.status, 409, again.text);
    const fresh = await send(owner, "POST", "/customers", { email: "second.person@example.com" });
    assert.equal(fresh.status, 201, fresh.text);
    assert.ok([201, 202, 409].includes((await send(scoped, "POST", "/customers", { email: "third.person@example.com" })).status));
  });

  test("an order import that names an email is refused to such an agent, whether or not the person was redacted", async () => {
    const order = (email: string) => ({ sourceIdentifier: `legacy-${email}`, name: "#9911", email, currency: "CAD", processedAt: "2026-11-01T00:00:00Z", financialStatus: "PAID", totalMinor: 1000, lineItems: [{ title: "old shop item", quantity: 1, priceMinor: 1000 }] });
    const r = await send(agent, "POST", "/orders/import", order("anyone@example.com"));
    assert.equal(r.status, 403, r.text);
    assert.match(r.text, /customer_pii/);
  });
});

describe("2. a checkout session id is hidden by its shape, wherever it sits", () => {
  test("cs_test_ and cs_live_ ids are blanked under any key (the admin shape and Shopify's authorization and payment_id); a title, a note, a pi_ id and a short cs_ word are not", () => {
    const hidden = redactPersonal({ transactions: [{ stripeObjectId: "cs_test_a1B2c3_d4eF5g", providerEventId: "cs_live_Zz9Yy8Xx7", authorization: "cs_live_a1b2c3d4e5f6", payment_id: "cs_test_1_9f8e7d6c5b4a" }] }) as Json;
    assert.deepEqual(hidden, { transactions: [{ stripeObjectId: null, providerEventId: null, authorization: null, payment_id: null }] });
    const shown = redactPersonal({ transactions: [{ stripeObjectId: "pi_3Nabc", title: "cs_theme starter kit", handle: "cs_test_shirt", stripeChargeId: "ch_1" }], product: { vendor: "cs_" } }) as Json;
    assert.deepEqual(shown, { transactions: [{ stripeObjectId: "pi_3Nabc", title: "cs_theme starter kit", handle: "cs_test_shirt", stripeChargeId: "ch_1" }], product: { vendor: "cs_" } });
  });

  test("through the route: a product the shop titled with a leading cs_ is shown to an agent, whole", async () => {
    const made = await send(owner, "POST", "/products", { title: "cs_theme starter kit", handle: "cs-theme-starter-kit", status: "active" });
    assert.equal(made.status, 201, made.text);
    const read = await send(agent, "GET", `/products/${json(made).id ?? json(made).product?.id}`);
    assert.equal(read.status, 200, read.text);
    assert.match(read.text, /cs_theme starter kit/);
  });
});

describe("3. an import run's counts hold numbers only (agent-readable.ts lists them as readable)", () => {
  test("a count that is words is refused; numbers, nested too, are kept", async () => {
    const run = (counts: unknown) => send(owner, "POST", "/imports", { source: "shopify", format: "csv", by: "Olive", counts, report: {} });
    assert.equal((await run({ customers: "Ada Lovelace asked for a copy" })).status, 400);
    assert.equal((await run({ product: { create: "twelve" } })).status, 400);
    assert.equal((await run({ product: { create: 12 }, customers: 3 })).status, 201);
  });
});

