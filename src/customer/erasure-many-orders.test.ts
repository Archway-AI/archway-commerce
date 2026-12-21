// A customer with a long order history is erased. Each list the erasure builds from a person's records (their orders and the
// records of those, their requests, their events, their Stripe ids) is one array parameter: a statement takes at most 65,535 bind parameters
// (08P01). The orders, requests, contracts and drafts here are copied in bulk
// from rows the real routes made, so the erasure reads the same shapes.
import { registerBillingRoute } from "../subscriptions/test-support.ts";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import { erase, mk } from "./erasure-test-support.ts";

const ORDERS = 12_000;
const CONTRACTS = 500;
const T = { street: "164 Zqbprivate St", own: "Zqbown keep this" };

describe("erasure of a customer with a long order history", () => {
  test(`${ORDERS} orders, ${ORDERS} requests and ${CONTRACTS} subscriptions are erased in one go; another customer's request stays`, async (t) => {
    const setup = performance.now();
    const w = await orderWorld("erasebulk");
    try {
      const orgId = w.shop.orgId;
      const q = (text: string, args: unknown[] = []) => w.t.pool.query(text, args);
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "zqb-buyer@zqb-erase.test" });
      const buyer = order.customerId!;
      assert.ok(buyer, "the setup: the order is the buyer's");
      const recipient = await mk(w, "zqb-recipient@zqb-erase.test", "Zqbrecipient");
      // The gift case through the real route: the recipient's id as a whole value makes db/0623 record the recipient as the request's owner.
      await w.ok("PATCH", `/orders/${order.number}`, { shippingAddress: { firstName: "Ada", lastName: "Buyer", address1: T.street, address2: recipient, city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1" } });
      await w.ok("PATCH", `/orders/${order.number}`, { note: "Zqbseed" });
      const theirs = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "zqb-recipient@zqb-erase.test" });
      assert.equal(theirs.customerId, recipient, "the setup: the second order is the recipient's");
      await w.ok("PATCH", `/orders/${theirs.number}`, { note: T.own });
      const own = async () => (await q(`select params, outcome, execution_result, subject_owner_id::text o from base.cm__gov_requests
        where org_id = $1 and action = 'cm.order.update' and params ->> 'idOrNumber' = $2`, [orgId, theirs.id])).rows;
      const ownBefore = await own();
      assert.equal(ownBefore.length, 1);

      // The buyer's history: closed, fulfilled, paid through Stripe (a session, an intent and a charge each), each with a note.
      // (A copy is built once per row, in a lateral: `(f(row)).*` would run f once per column.)
      await q(`insert into base.cm__orders select c.* from base.cm__orders o, generate_series(1, $3::int) g, jsonb_populate_record(null::base.cm__orders, to_jsonb(o) || jsonb_build_object(
          'id', uuidv7(), 'legacy_id', 7100000000 + g, 'number', 500000 + g, 'checkout_id', null, 'note', 'Zqbnote ' || g, 'status', 'closed', 'fulfillment_status', 'fulfilled',
          'stripe_checkout_session_id', 'cs_zqb_' || g, 'stripe_payment_intent_id', 'pi_zqb_' || g, 'stripe_charge_id', 'ch_zqb_' || g, 'stripe_invoice_id', null)) c
        where o.org_id = $1 and o.id = $2`, [orgId, order.id, ORDERS]);
      // A shop's tables have statistics, as autovacuum keeps them; without them db/0623's trigger plans a scan of every order for each request below.
      await q("analyze base.cm__orders");
      // Their subscriptions, each with an open draft.
      const route = await registerBillingRoute(w.db, orgId);
      await q(`insert into base.cm__subscription_contracts (org_id, id, legacy_id, customer_id, status, currency, stripe_subscription_id, billing_interval, billing_interval_count,
          delivery_interval, delivery_interval_count, lines, note, payment_provider, provider_account_id, merchant_account_id)
        select $1, uuidv7(), 7200000000 + g, $2, 'active', 'CAD', 'sub_zqb_' || g, 'MONTH', 1, 'MONTH', 1, '[]', 'Zqbcnote ' || g, 'stripe', $4, $5 from generate_series(1, $3::int) g`, [orgId, buyer, CONTRACTS, route.providerAccountId, route.merchantAccountId]);
      await q(`insert into base.cm__subscription_drafts (org_id, id, contract_id, base_version, status, delivery_price_minor, lines, note)
        select org_id, uuidv7(), id, 1, 'open', 0, '[]', 'Zqbdnote ' || legacy_id from base.cm__subscription_contracts where org_id = $1 and customer_id = $2`, [orgId, buyer]);
      // A request on each order, draft and contract, copied from the one the route made; db/0623's trigger labels each copy as it labels any request.
      const [seed] = (await q(`select id from base.cm__gov_requests where org_id = $1 and action = 'cm.order.update' and params #>> '{body,note}' = 'Zqbseed'`, [orgId])).rows;
      const copy = (records: string, key: string, action: string, params: string, noted: string, partition = "") => q(`insert into base.cm__gov_requests select c.* from base.cm__gov_requests r, ${records},
          jsonb_populate_record(null::base.cm__gov_requests, to_jsonb(r) || jsonb_build_object('id', uuidv7(), 'action', ${action}, 'idempotency_key', 'zqb-' || ${key}, 'params', ${params})) c
        where r.org_id = $1 and r.id = $2 and x.org_id = $1 and x.note like $4 ${partition}`, [orgId, seed.id, recipient, noted]);
      // Every tenth order's request carries a street and the recipient's id as a whole value: db/0623 makes the recipient its owner, as with the gift above.
      // Disjoint batches let Postgres run the ownership trigger concurrently.
      // Every order still gets one request and the erase remains a single call.
      const batches = 4;
      await Promise.all(Array.from({ length: batches }, (_, i) => copy("base.cm__orders x", "x.number", "r.action", `jsonb_build_object('idOrNumber', x.id::text, 'body', case when x.number % 10 = 0
        then jsonb_build_object('shippingAddress', jsonb_build_object('address1', 'Zqbstreet ' || x.number, 'address2', $3::text)) else jsonb_build_object('note', 'Zqbreq ' || x.number) end)`, "Zqbnote %", `and x.number % ${batches} = ${i}`)));
      // The draft and contract requests name the recipient too (a gift's recipient in an attribute): only what they act on makes them the buyer's.
      await copy("base.cm__subscription_drafts x", "x.id", "'cm.subscription.draft_edit'", `jsonb_build_object('draftId', x.id::text, 'body', jsonb_build_object('customAttributes', jsonb_build_array(jsonb_build_object('key', 'gift_for', 'value', $3::text)), 'note', 'Zqbdreq'))`, "Zqbdnote %");
      await copy("base.cm__subscription_contracts x", "x.id", "'cm.subscription.update'", `jsonb_build_object('contractId', x.id::text, 'body', jsonb_build_object('customAttributes', jsonb_build_array(jsonb_build_object('key', 'gift_for', 'value', $3::text)), 'note', 'Zqbcreq'))`, "Zqbcnote %");
      await q("analyze base.cm__gov_requests, base.cm__subscription_contracts, base.cm__subscription_drafts");
      const counted = (await q(`select (select count(*) from base.cm__orders where org_id = $1 and customer_id = $2)::int orders,
        (select count(*) from base.cm__gov_requests where org_id = $1 and idempotency_key like 'zqb-%')::int requests,
        (select count(*) from base.cm__gov_requests where org_id = $1 and action = 'cm.order.update' and idempotency_key like 'zqb-%' and subject_owner_id = $3)::int "recipientOwned"`, [orgId, buyer, recipient])).rows[0];
      assert.deepEqual(counted, { orders: ORDERS + 1, requests: ORDERS + 2 * CONTRACTS, recipientOwned: ORDERS / 10 }, "the setup: the bulk rows are the buyer's, and db/0623 gave every tenth request to the recipient");

      t.diagnostic(`setup took ${Math.round(performance.now() - setup)} ms`);
      const started = performance.now();
      try { await erase(w, buyer); } finally { t.diagnostic(`erasure of ${ORDERS} orders and ${counted.requests} requests ran ${Math.round(performance.now() - started)} ms`); }

      const left = (await q(`select
        (select count(*) from base.cm__orders where org_id = $1 and note is not null)::int "orderNotes",
        (select count(*) from base.cm__gov_requests where org_id = $1 and params::text ~ 'Zqb(req|dreq|creq|street|seed)|164 Zqbprivate')::int "requestWords",
        (select count(*) from base.cm__outbox where org_id = $1 and payload::text like '%Zqbprivate%')::int "eventStreets",
        (select count(*) from base.cm__subscription_contracts where org_id = $1 and note is not null)::int "contractNotes",
        (select count(*) from base.cm__subscription_drafts where org_id = $1 and note is not null)::int "draftNotes",
        (select count(*) from base.cm__customers where org_id = $1 and id = $2 and redacted_at is null)::int "unredacted"`, [orgId, buyer])).rows[0];
      assert.deepEqual(left, { orderNotes: 1, requestWords: 0, eventStreets: 0, contractNotes: 0, draftNotes: 0, unredacted: 0 },
        "only the recipient's own order keeps its note; nothing the buyer's orders, requests, events and subscriptions said is left");
      assert.deepEqual(await own(), ownBefore, "the recipient's own request keeps its parameters, outcome and owner");
    } finally { await w.done(); }
  });
});
