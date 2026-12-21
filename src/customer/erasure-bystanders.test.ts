// Erasing one customer must not change any row that is about another customer, however much that row looks like
// the erased person's. The world has look-alike BYSTANDERS next to the people who are erased: a customer whose address contains the erased address (kwx1@ beside wx1@),
// a customer who now holds an address the erased person used before, a draft reassigned from the erased customer to another, a note that says the erased address,
// and another customer's order that is still awaiting payment (its confirmation has not been sent). Every bystander row is read before the erasure and compared after it,
// byte for byte; the erased people's data is searched for in every column; then every delivery is run.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { SHOPIFY_ENUM } from "../events/shopify/topics.ts";
import { deliverWebhooks } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { withTx } from "../db/client.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { shopDetails } from "./erasure-test-support.ts";
import { emailHash, redactCustomer } from "./privacy.ts";

const A = { oldEmail: "zqb.old@zqb-erase.test", email: "wx1@zqb-erase.test", first: "Zqbaaafirst", last: "Zqbaaalast", phone: "+14155550301", note: "cnote-zqbaaa-1", draftNote: "dnote-zqbaaa-2",
  street: "71 Zqbaaa Wharf", line: "dline-zqbaaa-3", orderNote: "onote-zqbaaa-4", refund: "refundwhy-zqbaaa-5", moved: "dline-zqbmoved-6" };
const Z = { pre: "zqb.zpre@zqb-erase.test", email: "zqb.znew@zqb-erase.test", first: "Zqbzzzfirst", note: "cnote-zqbzzz-1", draftNote: "dnote-zqbzzz-2", street: "75 Zqbzzz Row", line: "dline-zqbzzz-3" };
const K = { email: "kwx1@zqb-erase.test", first: "Zqbkkkfirst" };
const R = { first: "Zqbrrrfirst", draftNote: "dnote-zqbrrr-1" };
const B = { email: "zqb.bee@zqb-bystand.test", first: "Zqbbbbfirst", orderNote: `ship soon, was ${A.email} before`, draftLine: "dline-zqbbbb-1" };
// Text only the erased people's rows hold. (An address is checked separately, as a whole value: kwx1@ holds wx1@.)
const ERASED_TOKENS = [A.first, A.last, A.phone, A.note, A.draftNote, A.street, A.line, A.orderNote, A.refund, Z.first, Z.note, Z.draftNote, Z.street, Z.line];
// A.email is not searched for as a plain value: the bystander note and the bystander draft note say it on purpose. It is checked where it is a structured email field.
const ERASED_ADDRESSES = [Z.pre, Z.email];

const config: EventsConfig = { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false };
const enumOf = new Map(SHOPIFY_ENUM.map(([value, topic]) => [topic, value]));

describe("erasure leaves every other customer's rows as they were", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("b8bystanders", { events: config }); });
  after(async () => { await w.done(); });

  async function survivors(tokens: string[], whole: boolean): Promise<string[]> {
    const { rows: cols } = await w.t.pool.query(`
      select c.table_schema, c.table_name, c.column_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
      where t.table_type = 'BASE TABLE' and c.table_schema not in ('pg_catalog', 'information_schema')
        and (c.data_type in ('text', 'character varying', 'character', 'jsonb', 'json') or (c.data_type = 'ARRAY' and c.udt_name in ('_text', '_varchar', '_jsonb')))
      order by 1, 2, 3`);
    const hits: string[] = [];
    for (const { table_schema: s, table_name: t, column_name: col } of cols) {
      const test = whole
        ? `lower("${col}"::text) = tok or lower("${col}"::text) like '%"' || tok || '"%'`
        : `"${col}"::text ilike '%' || replace(replace(tok, '\\', '\\\\'), '%', '\\%') || '%'`;
      const found = await w.t.pool.query(`select distinct tok from unnest($1::text[]) tok where exists (select 1 from "${s}"."${t}" where ${test})`, [tokens]);
      for (const r of found.rows) hits.push(`${s}.${t}.${col}: ${r.tok}`);
    }
    return hits;
  }

  /** Every row about the bystanders, as JSON text by table and key: the rows that say a bystander's address, name or id, and the rows recorded for no one else. */
  async function snapshot(ids: string[], markers: string[]): Promise<Map<string, string>> {
    await settleBackgroundEmails();
    const org = w.shop.orgId;
    const like = markers.map((m) => `%${m}%`);
    const out = new Map<string, string>();
    const take = async (name: string, sqlText: string, params: unknown[]) => {
      for (const r of (await w.t.pool.query(sqlText, params)).rows) out.set(`${name}:${r.k}`, r.v);
    };
    await take("outbox", `select id::text k, to_jsonb(o)::text v from base.cm__outbox o where org_id = $1 and ((cardinality(subject_customer_ids) > 0 and subject_customer_ids <@ $2::uuid[]) or payload::text ilike any($3) or email_recipient = any($4))`, [org, ids, like, [...markers, ...ids]]);
    await take("delivery", `select (outbox_id::text || '/' || subscription_id::text) k, to_jsonb(d)::text v from base.cm__webhook_deliveries d where org_id = $1 and outbox_id in (select id from base.cm__outbox where org_id = $1 and ((cardinality(subject_customer_ids) > 0 and subject_customer_ids <@ $2::uuid[]) or payload::text ilike any($3)))`, [org, ids, like]);
    await take("request", `select id::text k, to_jsonb(r)::text v from base.cm__gov_requests r where org_id = $1 and ((cardinality(subject_customer_ids) > 0 and subject_customer_ids <@ $2::uuid[]) or params::text ilike any($3) or outcome::text ilike any($3) or execution_result::text ilike any($3))`, [org, ids, like]);
    await take("receipt", `select id::text k, to_jsonb(g)::text v from base.cm__gov_receipts g where org_id = $1 and request_id in (select id from base.cm__gov_requests where org_id = $1 and ((cardinality(subject_customer_ids) > 0 and subject_customer_ids <@ $2::uuid[]) or params::text ilike any($3)))`, [org, ids, like]);
    await take("draft", `select id::text k, to_jsonb(d)::text v from base.cm__draft_orders d where org_id = $1 and customer_id = any($2::uuid[])`, [org, ids]);
    await take("customer", `select id::text k, to_jsonb(c)::text v from base.cm__customers c where org_id = $1 and id = any($2::uuid[])`, [org, ids]);
    await take("order", `select id::text k, to_jsonb(o)::text v from base.cm__orders o where org_id = $1 and customer_id = any($2::uuid[])`, [org, ids]);
    await take("cart", `select id::text k, to_jsonb(c)::text v from base.cm__carts c where org_id = $1 and verified_customer_id = any($2::uuid[])`, [org, ids]);
    return out;
  }

  test("look-alikes of the erased people are left exactly as they were; the erased people's data is gone; the deliveries still go to the others", async () => {
    for (const [i, topic] of Object.keys(EVENT_CATALOGUE).entries()) await w.admin("POST", "/webhooks", { topic: enumOf.get(topic) ?? topic, webhookSubscription: { callbackUrl: `https://hooks.example.com/b8/${i}` } });
    const id = (r: any) => String(r.customer?.id ?? r.id);

    // A: erased. Made under one address, which another customer holds afterwards; changed to wx1@. A draft that is A's and one that is reassigned to B afterwards.
    const a = id(await w.ok("POST", "/customers", { email: A.oldEmail, firstName: A.first, lastName: A.last, phone: A.phone, note: A.note }, 201));
    const draftA = await w.ok("POST", "/draft-orders", { customerId: a, email: A.oldEmail, note: A.draftNote, shippingAddress: { address1: A.street, city: "Toronto", countryCode: "CA", zip: "M5V 1A1", firstName: A.first },
      lines: [{ title: A.line, quantity: 1, priceMinor: 1500 }] }, 201);
    const orderA = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: A.oldEmail });
    await w.ok("PATCH", `/orders/${orderA.number}`, { note: A.orderNote });
    await w.ok("POST", `/orders/${orderA.number}/refunds`, { amountMinor: 100, reason: A.refund }, 201);
    const got = (await w.admin("GET", `/customers/${a}`)).json;
    await w.ok("PATCH", `/customers/${a}`, { expectedVersion: got.version, email: A.email });

    // B: another customer. A draft that was A's and was reassigned to B; a draft whose note is A's address; an order whose note says A's address, still awaiting payment.
    const b = id(await w.ok("POST", "/customers", { email: B.email, firstName: B.first }, 201));
    const moved = await w.ok("POST", "/draft-orders", { customerId: a, email: A.oldEmail, note: "moved", lines: [{ title: A.moved, quantity: 1, priceMinor: 700 }] }, 201);
    await w.ok("PATCH", `/draft-orders/${moved.draftOrder.id}`, { expectedVersion: moved.draftOrder.version, customerId: b, email: B.email });
    await w.ok("POST", "/draft-orders", { customerId: b, email: B.email, note: A.email, lines: [{ title: B.draftLine, quantity: 1, priceMinor: 900 }] }, 201);
    const orderB = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: B.email, paid: false });
    await w.ok("PATCH", `/orders/${orderB.number}`, { note: B.orderNote });

    // K: an address that contains A's (kwx1@ holds wx1@), with an order awaiting payment.
    const k = id(await w.ok("POST", "/customers", { email: K.email, firstName: K.first }, 201));
    const orderK = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: K.email, paid: false });

    // R: a customer who holds A's old address now, with a draft and an order.
    const r = id(await w.ok("POST", "/customers", { email: A.oldEmail, firstName: R.first }, 201));
    await w.ok("POST", "/draft-orders", { customerId: r, email: A.oldEmail, note: R.draftNote, lines: [{ title: "r line", quantity: 1, priceMinor: 500 }] }, 201);

    // Z: erased. A draft made with an address before the customer exists; the customer is made with that address, then changes it.
    await w.ok("POST", "/draft-orders", { email: Z.pre, note: Z.draftNote, shippingAddress: { address1: Z.street, city: "Toronto", countryCode: "CA", zip: "M5V 1A1" }, lines: [{ title: Z.line, quantity: 1, priceMinor: 800 }] }, 201);
    await w.t.pool.query("update base.cm__draft_orders set customer_id = null where org_id = $1 and email = $2", [w.shop.orgId, Z.pre]);
    const z = id(await w.ok("POST", "/customers", { email: Z.pre, firstName: Z.first, note: Z.note }, 201));
    const gz = (await w.admin("GET", `/customers/${z}`)).json;
    await w.ok("PATCH", `/customers/${z}`, { expectedVersion: gz.version, email: Z.email });

    // Stored webhook bodies for everything so far (one failed try), then one more event of each bystander that is not tried.
    const fail = (async () => new Response("no", { status: 503 })) as unknown as typeof globalThis.fetch;
    await deliverWebhooks(w.t.db, config, { fetch: fail });
    await w.ok("PATCH", `/orders/${orderK.number}`, { note: "k note" });

    const bystanders = [b, k, r];
    const markers = [B.email, K.email, B.first, K.first, R.first, R.draftNote, B.draftLine, ...bystanders];
    const before = await snapshot(bystanders, markers);
    const kinds = new Set([...before.keys()].map((key) => key.split(":")[0]));
    for (const kind of ["outbox", "delivery", "request", "draft", "customer", "order"]) assert.ok(kinds.has(kind), `the snapshot holds ${kind} rows`);
    assert.ok([...before.keys()].filter((key) => key.startsWith("delivery:")).length >= 5, "bystander webhook bodies are stored");
    const pendingBefore = (await w.t.pool.query(`select count(*)::int n from base.cm__outbox where org_id = $1 and delivered_at is null and topic like 'orders/%' and payload::text ilike any($2)`, [w.shop.orgId, [`%${K.email}%`, `%${B.email}%`]])).rows[0].n;
    assert.ok(pendingBefore >= 2, "two orders still await their confirmation");
    // The planted data is found, so an empty result after means something.
    const planted = await survivors(ERASED_TOKENS, false);
    for (const token of [A.draftNote, A.line, A.refund, Z.draftNote, Z.line, Z.note]) assert.ok(planted.some((h) => h.endsWith(`: ${token}`)), `${token} is planted`);
    assert.ok((await survivors(ERASED_ADDRESSES, true)).some((h) => h.endsWith(`: ${Z.pre}`)), "the address of the draft made before the customer is planted");

    for (const customerId of [a, z]) {
      await withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, customerId, { by: "mike", reason: "erasure test" }, true, new Date()));
    }

    // No bystander row changed: not one byte.
    const after = await snapshot(bystanders, markers);
    const changed = [...before].filter(([key, value]) => after.get(key) !== value).map(([key]) => key);
    assert.deepEqual(changed, [], `erasing another customer changed rows of look-alike customers:\n${changed.map((key) => `${key}\n  before ${before.get(key)}\n  after  ${after.get(key)}`).join("\n")}`);
    assert.deepEqual([...after.keys()].filter((key) => !before.has(key)), [], "no bystander row appeared");
    assert.equal((await w.t.pool.query(`select count(*)::int n from base.cm__outbox where org_id = $1 and delivered_at is null and topic like 'orders/%' and payload::text ilike any($2)`, [w.shop.orgId, [`%${K.email}%`, `%${B.email}%`]])).rows[0].n, pendingBefore, "the pending confirmations are still pending");

    // The erased people's data is gone, from every column.
    const left = [...await survivors(ERASED_TOKENS, false), ...await survivors(ERASED_ADDRESSES, true)];
    assert.deepEqual(left, [], `the erased people's data survives in:\n${left.join("\n")}`);

    const asEmailField = async (table: string, col: string) => (await w.t.pool.query(`select count(*)::int n from base.${table} where org_id = $1 and jsonb_path_exists(${col}, 'strict $.**.email ? (@ == "${A.email}")')`, [w.shop.orgId])).rows[0].n;
    assert.equal(await asEmailField("cm__outbox", "payload") + await asEmailField("cm__gov_requests", "params") + await asEmailField("cm__gov_requests", "outcome"), 0, "A's address is not left as an email field");
    assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__draft_orders where org_id = $1 and lower(email) = $2", [w.shop.orgId, A.email])).rows[0].n, 0);

    // Every delivery is run: the others' events are sent as they were, the erased people's data is not sent.
    const sent: string[] = [];
    const capture = (async (url: string, init: RequestInit) => { sent.push(String(init.body)); return new Response(null, { status: 200 }); }) as unknown as typeof globalThis.fetch;
    for (let round = 0; round < 4; round++) {
      await w.t.pool.query("update base.cm__webhook_deliveries set next_attempt_at = now() - interval '1 minute' where delivered_at is null and suppressed_at is null");
      if (!(await deliverWebhooks(w.t.db, config, { fetch: capture, now: new Date(Date.now() + 86_400_000 * (round + 1)) })).claimed) break;
    }
    const all = sent.join("\n").toLowerCase();
    assert.ok(all.includes(K.email) && all.includes(B.email), "the others' events are still delivered with their own address");
    for (const token of ERASED_TOKENS) assert.ok(!all.includes(token.toLowerCase()), `a delivery sent ${token}`);
    for (const address of [...ERASED_ADDRESSES]) assert.ok(!all.includes(`"${address}"`), `a delivery sent ${address}`);
    assert.ok(!/"(?:contact_)?email":"wx1@zqb-erase\.test"/.test(all), "a delivery sent A's address as an email field");
    assert.deepEqual(await w.violations(), []);
  });
});

// ---- Whose a stored copy is, is decided by WHO HELD THE ADDRESS WHEN THE ROW WAS WRITTEN (db/0622, cm__customer_emails), ----
// not by who holds it today and never from an update that failed; a row the erased person OWNS loses every personal field; the shop's own address is never customer data.

/** The columns (text, jsonb, text arrays) of every table, searched for the tokens (a plain substring, case-blind). */
async function tokensLeft(w: OrderWorld, tokens: string[]): Promise<string[]> {
  const { rows: cols } = await w.t.pool.query(`
    select c.table_schema, c.table_name, c.column_name from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
    where t.table_type = 'BASE TABLE' and c.table_schema not in ('pg_catalog', 'information_schema')
      and (c.data_type in ('text', 'character varying', 'character', 'jsonb', 'json') or (c.data_type = 'ARRAY' and c.udt_name in ('_text', '_varchar', '_jsonb')))
    order by 1, 2, 3`);
  const hits: string[] = [];
  for (const { table_schema: s, table_name: t, column_name: col } of cols) {
    const found = await w.t.pool.query(`select distinct tok from unnest($1::text[]) tok where exists (select 1 from "${s}"."${t}" where "${col}"::text ilike '%' || tok || '%')`, [tokens]);
    for (const r of found.rows) hits.push(`${s}.${t}.${col}: ${r.tok}`);
  }
  return hits;
}

describe("ownership by who held the address when the row was written", () => {
  const idOf = (r: any) => String(r.customer?.id ?? r.id);
  const erase = (w: OrderWorld, customerId: string) => withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, customerId, { by: "mike", reason: "erasure test" }, true, new Date()));
  const addr = (street: string, first: string) => ({ address1: street, city: "Toronto", countryCode: "CA", zip: "M5V 1A1", firstName: first });
  const rowsAbout = async (w: OrderWorld, ids: string[], markers: string[]) => {
    await settleBackgroundEmails();
    const out = new Map<string, string>();
    const org = w.shop.orgId;
    const like = markers.map((m) => `%${m}%`);
    const take = async (name: string, text: string, params: unknown[]) => { for (const r of (await w.t.pool.query(text, params)).rows) out.set(`${name}:${r.k}`, r.v); };
    await take("outbox", "select id::text k, to_jsonb(o)::text v from base.cm__outbox o where org_id = $1 and (subject_owner_id = any($2::uuid[]) or payload::text ilike any($3))", [org, ids, like]);
    await take("request", "select id::text k, to_jsonb(r)::text v from base.cm__gov_requests r where org_id = $1 and (subject_owner_id = any($2::uuid[]) or params::text ilike any($3))", [org, ids, like]);
    await take("receipt", "select id::text k, to_jsonb(g)::text v from base.cm__gov_receipts g where org_id = $1 and request_id in (select id from base.cm__gov_requests where org_id = $1 and (subject_owner_id = any($2::uuid[]) or params::text ilike any($3)))", [org, ids, like]);
    await take("draft", "select id::text k, to_jsonb(d)::text v from base.cm__draft_orders d where org_id = $1 and (customer_id = any($2::uuid[]) or email ilike any($3))", [org, ids, like]);
    await take("customer", "select id::text k, to_jsonb(c)::text v from base.cm__customers c where org_id = $1 and id = any($2::uuid[])", [org, ids]);
    return out;
  };

  test("a row the erased person owns loses every personal field, even with another customer's contact address in it; a row they only share loses only their own values", async () => {
    for (const erasedIsOwner of [true, false]) {
      const tag = erasedIsOwner ? "owner" : "second";
      const w = await orderWorld(`b10own${tag}`);
      try {
        const T = { uEmail: `own-u-${tag}@zqc-erase.test`, wEmail: `own-w-${tag}@zqc-erase.test`, uFirst: `Zqcuuu${tag}`, wFirst: `Zqcwww${tag}`, note: `dnote-zqc-${tag}`, street: `9 Zqc ${tag} Lane`, line: `dline-zqc-${tag}` };
        const u = idOf(await w.ok("POST", "/customers", { email: T.uEmail, firstName: T.uFirst, note: `cnote-${T.uFirst}` }, 201));
        const x = idOf(await w.ok("POST", "/customers", { email: T.wEmail, firstName: T.wFirst, note: `cnote-${T.wFirst}` }, 201));
        // U's draft, with W's address as its contact email.
        const draft = await w.ok("POST", "/draft-orders", { customerId: u, email: T.wEmail, note: T.note, shippingAddress: addr(T.street, T.uFirst), lines: [{ title: T.line, quantity: 1, priceMinor: 900 }] }, 201);
        assert.ok(draft.draftOrder.id);
        // The request and the event of that draft are recorded as U's (their owner), and also name W.
        const owner = (await w.t.pool.query("select subject_owner_id::text o, subject_customer_ids::text[] s from base.cm__gov_requests where org_id = $1 and action = 'cm.draft_order.create' order by created_at desc limit 1", [w.shop.orgId])).rows[0];
        assert.equal(owner.o, u, "the owner of the request is the draft's customer");
        assert.ok(owner.s.includes(x), "and it names the customer who holds the contact address");
        const erased = erasedIsOwner ? u : x;
        const bystander = erasedIsOwner ? x : u;
        const snapBefore = await rowsAbout(w, [bystander], [bystander === x ? T.wFirst : T.uFirst]);
        await erase(w, erased);
        const left = await tokensLeft(w, erasedIsOwner ? [T.uFirst, T.note, T.street, T.line] : [T.wFirst, T.wEmail]);
        if (erasedIsOwner) {
          assert.deepEqual(left, [], "everything the owner's rows held is gone, from request, receipt, event and draft");
          const approvals = JSON.stringify((await w.admin("GET", "/approvals?status=executed")).json);
          for (const tok of [T.uFirst, T.note, T.street]) assert.ok(!approvals.includes(tok), `approvals show ${tok}`);
        } else {
          // W is only named in U's rows: their address goes from those rows, U's own data in them stays.
          // (U's draft keeps its contact address: it is U's record.)
          assert.deepEqual(left.filter((h) => h !== "base.cm__draft_orders.email: " + T.wEmail), [], "W's own values are gone from the rows U owns");
          const req = (await w.t.pool.query("select params::text p from base.cm__gov_requests where org_id = $1 and action = 'cm.draft_order.create' order by created_at desc limit 1", [w.shop.orgId])).rows[0].p;
          assert.ok(req.includes(T.note) && req.includes(T.street), "U's own values stay in the shared request");
          const evt = (await w.t.pool.query("select payload::text p from base.cm__outbox where org_id = $1 and topic = 'draft_orders/create' order by created_at desc limit 1", [w.shop.orgId])).rows[0].p;
          assert.ok(evt.includes(T.note), "and in the shared event");
          assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__draft_orders where org_id = $1 and note = $2", [w.shop.orgId, T.note])).rows[0].n, 1, "U's draft is untouched");
        }
        void snapBefore;
        assert.deepEqual(await w.violations(), []);
      } finally { await w.done(); }
    }
  });

  test("a customer-less draft written while the erased person held the address is theirs, though another customer holds it now; one written after they gave it up is not", async () => {
    const w = await orderWorld("b10reuse");
    try {
      const X = "reuse-x@zqc-erase.test", X2 = "reuse-x2@zqc-erase.test";
      const u = idOf(await w.ok("POST", "/customers", { email: X, firstName: "Zqcreuseu", note: "cnote-zqcreuseu" }, 201));
      // Written while U holds X, with no customer on it (made before it was linked).
      await w.ok("POST", "/draft-orders", { email: X, note: "dnote-zqcreuse-held", shippingAddress: addr("1 Zqcheld Street", "Zqcreuseu"), lines: [{ title: "dline-zqcreuse-held", quantity: 1, priceMinor: 500 }] }, 201);
      await w.t.pool.query("update base.cm__draft_orders set customer_id = null where org_id = $1 and email = $2", [w.shop.orgId, X]);
      const got = (await w.admin("GET", `/customers/${u}`)).json;
      await w.ok("PATCH", `/customers/${u}`, { expectedVersion: got.version, email: X2 });
      await new Promise((r) => setTimeout(r, 20));
      // Nobody holds X now. A stranger's draft, with no customer, is written after U gave it up.
      await w.ok("POST", "/draft-orders", { email: X, note: "dnote-zqcreuse-later", shippingAddress: addr("2 Zqclater Street", "Zqclaterperson"), lines: [{ title: "dline-zqcreuse-later", quantity: 1, priceMinor: 500 }] }, 201);
      await new Promise((r) => setTimeout(r, 20));
      // Then a new customer takes X and has a draft of their own.
      const v = idOf(await w.ok("POST", "/customers", { email: X, firstName: "Zqcreusev", note: "cnote-zqcreusev" }, 201));
      await w.ok("POST", "/draft-orders", { customerId: v, email: X, note: "dnote-zqcreuse-v", shippingAddress: addr("3 Zqcv Street", "Zqcreusev"), lines: [{ title: "dline-zqcreuse-v", quantity: 1, priceMinor: 500 }] }, 201);
      const requestOfLater = (await w.t.pool.query("select id::text, subject_customer_ids::text[] s, subject_owner_id::text o from base.cm__gov_requests where org_id = $1 and params::text like '%dline-zqcreuse-later%'", [w.shop.orgId])).rows[0];
      assert.deepEqual(requestOfLater.s, [], "the stranger's draft request names nobody (nobody held the address then)");
      const bystanders = [v];
      const markers = ["Zqcreusev", "Zqclater", "dline-zqcreuse-later", "dline-zqcreuse-v"];
      const before = await rowsAbout(w, bystanders, markers);
      assert.ok(before.size >= 8, `the snapshot holds the later rows: ${before.size}`);
      await erase(w, u);
      const left = await tokensLeft(w, ["Zqcreuseu", "dnote-zqcreuse-held", "1 Zqcheld", "dline-zqcreuse-held", "cnote-zqcreuseu"]);
      assert.deepEqual(left, [], "what U's rows held while they held X is gone, including the draft with no customer on it");
      const after = await rowsAbout(w, bystanders, markers);
      const changed = [...before].filter(([k, val]) => after.get(k) !== val).map(([k]) => k);
      assert.deepEqual(changed, [], "the later holder's and the stranger's rows are exactly as they were");
      assert.deepEqual([...after.keys()].filter((k) => !before.has(k)), []);
      // X is not blocked for a customer: only U's current address is.
      const sha = async (e: string) => (await w.t.pool.query("select count(*)::int n from base.cm__redacted_emails where org_id = $1 and email_sha256 = $2", [w.shop.orgId, emailHash(e)])).rows[0].n;
      assert.equal(await sha(X2), 1, "the address they held when erased is suppressed");
      assert.equal(await sha(X), 0, "an address they gave up is not");
      await w.ok("POST", "/customers", { email: "reuse-after@zqc-erase.test", firstName: "Zqcafter" }, 201);
      assert.deepEqual(await w.violations(), []);
    } finally { await w.done(); }
  });

  test("an address the erased person gave up, which nobody holds now, is not theirs: a later user's rows stay and the address is not blocked", async () => {
    const w = await orderWorld("b10gaveup");
    try {
      const X = "gaveup-x@zqc-erase.test", X2 = "gaveup-x2@zqc-erase.test";
      const u = idOf(await w.ok("POST", "/customers", { email: X, firstName: "Zqcgaveupu", note: "cnote-zqcgaveupu" }, 201));
      const got = (await w.admin("GET", `/customers/${u}`)).json;
      await w.ok("PATCH", `/customers/${u}`, { expectedVersion: got.version, email: X2 });
      await new Promise((r) => setTimeout(r, 20));
      // A later user of X with no customer record: a draft and a payment event, all written after U gave X up.
      const draft = await w.ok("POST", "/draft-orders", { email: X, note: "dnote-zqcgaveup-later", shippingAddress: addr("5 Zqclateruser Street", "Zqclateruser"), lines: [{ title: "dline-zqcgaveup-later", quantity: 1, priceMinor: 500 }] }, 201);
      await w.t.pool.query("insert into base.cm__provider_events (org_id, provider, event_id, type, payload) values ($1, 'stripe', 'evt_zqcgaveup', 'charge.succeeded', $2::jsonb)",
        [w.shop.orgId, JSON.stringify({ id: "evt_zqcgaveup", type: "charge.succeeded", data: { object: { id: "ch_zqcgaveup", billing_details: { email: X, name: "Zqclateruser Person" } } } })]);
      const markers = ["Zqclateruser", "dline-zqcgaveup-later", "dnote-zqcgaveup-later", "evt_zqcgaveup", X];
      const before = await rowsAbout(w, [], markers);
      const providerBefore = (await w.t.pool.query("select payload::text p from base.cm__provider_events where org_id = $1 and payload::text like '%evt_zqcgaveup%'", [w.shop.orgId])).rows.map((r) => r.p as string);
      assert.ok([...before.keys()].some((k) => k.startsWith("draft:")) && [...before.keys()].some((k) => k.startsWith("outbox:")) && [...before.keys()].some((k) => k.startsWith("request:")), "the later user's rows are planted");
      await erase(w, u);
      const after = await rowsAbout(w, [], markers);
      // (Rows U owns carry X too, and go; the later user's rows are the ones that say what only they wrote.)
      const theirs = (val: string) => /Zqclateruser|dline-zqcgaveup-later|dnote-zqcgaveup-later|evt_zqcgaveup/.test(val);
      assert.ok([...before].filter(([, val]) => theirs(val)).length >= 4, "planted");
      assert.deepEqual([...before].filter(([k, val]) => theirs(val) && after.get(k) !== val).map(([k]) => k), [], "the later user's draft, request, receipt and event are exactly as they were");
      assert.equal((await w.t.pool.query("select note from base.cm__draft_orders where id = $1", [draft.draftOrder.id])).rows[0].note, "dnote-zqcgaveup-later");
      assert.deepEqual((await w.t.pool.query("select payload::text p from base.cm__provider_events where org_id = $1 and payload::text like '%evt_zqcgaveup%'", [w.shop.orgId])).rows.map((r) => r.p as string), providerBefore, "and the payment event");
      const sha = async (e: string) => (await w.t.pool.query("select count(*)::int n from base.cm__redacted_emails where org_id = $1 and email_sha256 = $2", [w.shop.orgId, emailHash(e)])).rows[0].n;
      assert.equal(await sha(X), 0, "the address they gave up is not suppressed");
      await w.ok("POST", "/customers", { email: X, firstName: "Zqclateruser" }, 201);
    } finally { await w.done(); }
  });

  test("an address named by an update that failed is not the person's: a stranger's rows with it are left alone", async () => {
    const w = await orderWorld("b10failed");
    try {
      const Y = "failed-y@zqc-erase.test";
      const u = idOf(await w.ok("POST", "/customers", { email: "failed-u@zqc-erase.test", firstName: "Zqcfailu", note: "cnote-zqcfailu" }, 201));
      const stale = await w.admin("PATCH", `/customers/${u}`, { expectedVersion: 99, email: Y });
      assert.equal(stale.status, 409, JSON.stringify(stale.json));
      // A stranger, with no customer record, who uses Y: a draft and its events.
      await w.ok("POST", "/draft-orders", { email: Y, note: "dnote-zqcfailstranger", shippingAddress: addr("4 Zqcstranger Street", "Zqcstranger"), lines: [{ title: "dline-zqcfailstranger", quantity: 1, priceMinor: 500 }] }, 201);
      const before = await rowsAbout(w, [], ["Zqcstranger", "dline-zqcfailstranger", Y]);
      assert.ok([...before.keys()].some((k) => k.startsWith("draft:")) && [...before.keys()].some((k) => k.startsWith("outbox:")), "the stranger's rows are planted");
      await erase(w, u);
      const after = await rowsAbout(w, [], ["Zqcstranger", "dline-zqcfailstranger", Y]);
      const changed = [...before].filter(([k, val]) => after.get(k) !== val).map(([k]) => k);
      // (The failed request is U's own and is wiped: it names U by id. Only the stranger's rows are checked.)
      assert.deepEqual(changed.filter((k) => !k.startsWith("request:") && !k.startsWith("receipt:")), [], "the stranger's draft, its request and its event were not touched");
      const stranger = (await w.t.pool.query("select note, email from base.cm__draft_orders where org_id = $1 and email = $2", [w.shop.orgId, Y])).rows;
      assert.equal(stranger.length, 1);
      assert.equal(stranger[0].note, "dnote-zqcfailstranger");
      assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__redacted_emails where org_id = $1 and email_sha256 = $2", [w.shop.orgId, emailHash(Y)])).rows[0].n, 0, "the address of the failed update is not suppressed");
      await w.ok("POST", "/customers", { email: Y, firstName: "Zqcnewy" }, 201);
    } finally { await w.done(); }
  });

  test("the shop's own address and a staff address are never customer data", async () => {
    const w = await orderWorld("b10shop");
    try {
      const SHOP = "front-desk@zqc-shop.test", STAFF = "staffer@zqc-shop.test";
      await w.ok("PATCH", "/shop", { contactEmail: SHOP, email: SHOP }, 200);
      await shopDetails(w, { staffNotificationAddresses: [STAFF] });
      const c1 = idOf(await w.ok("POST", "/customers", { email: SHOP, firstName: "Zqcshopcust", note: "cnote-zqcshop" }, 201));
      const c2 = idOf(await w.ok("POST", "/customers", { email: STAFF, firstName: "Zqcstaffcust", note: "cnote-zqcstaff" }, 201));
      // Shop-details requests: they carry the shop's address and say what the shop is called.
      await w.ok("PATCH", "/shop", { name: "Zqc Shop Name", email: SHOP }, 200);
      await shopDetails(w, { staffNotificationAddresses: [STAFF, "other-staff@zqc-shop.test"], contactEmail: SHOP });
      // An agent's request to change the shop's details waits for approval, and carries the shop's address.
      const st = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam" });
      const agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Bot", onBehalfOf: st.id });
      const pending = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/shop/details`, { method: "PATCH", headers: { authorization: `Bearer ${agent.key}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Zqc Pending Name", contactEmail: SHOP }) });
      assert.equal(pending.status, 202, await pending.clone().text());
      const shopRequests = async () => new Map((await w.t.pool.query("select id::text k, to_jsonb(r)::text v from base.cm__gov_requests r where org_id = $1 and action like 'cm.shop%'", [w.shop.orgId])).rows.map((r) => [r.k as string, r.v as string]));
      const before = await shopRequests();
      assert.ok(before.size >= 3, `shop requests are planted: ${before.size}`);
      assert.ok([...before.values()].every((v) => !v.includes('"redacted": true')));
      assert.deepEqual((await w.t.pool.query("select subject_customer_ids::text[] s from base.cm__gov_requests where org_id = $1 and action like 'cm.shop%'", [w.shop.orgId])).rows.filter((r) => r.s.length > 0), [], "no shop request is recorded as a customer's");
      await erase(w, c1);
      await erase(w, c2);
      const after = await shopRequests();
      assert.deepEqual([...before].filter(([k, v]) => after.get(k) !== v).map(([k]) => k), [], "the shop-details requests are unchanged by erasing the customers who hold the shop's addresses");
      const stillPending = (await w.t.pool.query("select status from base.cm__gov_requests where org_id = $1 and action like 'cm.shop%' and status = 'pending'", [w.shop.orgId])).rowCount;
      assert.equal(stillPending, 1, "the agent's request is still waiting, with its parameters");
      assert.deepEqual(await w.violations(), []);
    } finally { await w.done(); }
  });
});
