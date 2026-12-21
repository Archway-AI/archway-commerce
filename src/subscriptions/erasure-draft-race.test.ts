// An erasure that overlaps a subscription draft. Opening a draft copies the contract's attributes into a row of its own, and its
// commit writes them back to the contract, which each renewal order then carries. Draft writes take the customer's row first
// (src/customer/holders.ts), so a draft is opened wholly before the erasure (which then wipes it) or wholly after it (it copies what the erasure left).
// Every ordering here comes from a transaction the test holds open, never from a sleep.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { stripeEvent } from "../checkout/test-support.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { settledOrWaiting } from "../customer/erasure-test-support.ts";
import { withTx } from "../db/client.ts";
import { orders, sellingPlans, subscriptionContracts, subscriptionDrafts } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { commitDraft, openDraft } from "./drafts.ts";
import type { DraftRow } from "./drafts.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

/** Every value the person or staff gave the subscription starts with this, so a leftover copy is found by a text match on the row. */
const MARK = "race164";

/** A shop with one weekly contract made at checkout (its order's attribute), whose attribute staff then changed through a governed draft (cm.subscription.draft_edit). */
async function contractWithAttributes(tag: string) {
  const w = await world(tag, { flatShippingMinor: 0n });
  const gql = async (query: string, variables: Json) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query, variables }),
    });
    const body = (await res.json()) as { data?: any; errors?: unknown[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
  const [plan] = await w.t.db.select().from(sellingPlans).where(and(eq(sellingPlans.orgId, w.shop.orgId), eq(sellingPlans.name, "Every week")));
  const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], "race@example.com",
    [{ key: "gift_message", value: `${MARK}-checkout` }]);
  const started = await startCheckout(w, cart);
  assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "race@example.com" }))).status, 200);
  assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
  const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId));
  const contractGid = `gid://shopify/SubscriptionContract/${contract.legacyId}`;
  const draftId = (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } } }`, { id: contractGid })).subscriptionContractUpdate.draft.id;
  const staff = [{ key: "gift_message", value: `${MARK}-staff` }];
  assert.deepEqual((await gql(`mutation($d: ID!, $a: [AttributeInput!]) { subscriptionDraftUpdate(draftId: $d, input: { customAttributes: $a }) { userErrors { message } } }`,
    { d: draftId, a: staff })).subscriptionDraftUpdate.userErrors, []);
  assert.deepEqual((await gql(`mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { userErrors { message } } }`, { d: draftId })).subscriptionDraftCommit.userErrors, []);
  const [edited] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId));
  assert.deepEqual(edited.customAttributes, staff, "the setup gave the contract staff's attributes");
  return { w, contract: edited, checkoutId: started.checkout.id };
}

/** The customer's erasure, in a transaction of its own (forced: the origin order is not shipped). */
const erase = (w: World, customerId: string) =>
  withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, customerId, { by: "staff", reason: "erasure request" }, true, new Date()), { orgId: w.shop.orgId });

/** Commits the draft, then a paid renewal invoice makes an order from the contract: returns the contract as committed and that order. */
async function commitAndRenew(w: World, draft: DraftRow, checkoutId: string) {
  const committed = await commitDraft(w.t.db, w.stripe, w.shop.orgId, draft.id, randomUUID(), undefined);
  const id = `in_race_${randomUUID()}`;
  assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id, total: 1800 })))).status, 200);
  const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, id)));
  assert.ok(order, "the renewal made an order");
  return { committed, order };
}

/** What is left of the person's attributes, read from the tables themselves. */
async function leftovers(w: World, contractId: string) {
  const rows = async (query: string, args: unknown[] = []) => (await w.t.pool.query(query, [w.shop.orgId, ...args])).rows;
  const marked = async (table: string, columns: string[]) =>
    (await rows(`select count(*)::int n from base.${table} where org_id = $1 and (${columns.map((c) => `coalesce(${c}::text, '') like '%${MARK}%'`).join(" or ")})`))[0].n as number;
  const [contract] = await rows("select custom_attributes from base.cm__subscription_contracts where org_id = $1 and id = $2", [contractId]);
  return {
    contract: contract.custom_attributes,
    drafts: (await rows("select custom_attributes from base.cm__subscription_drafts where org_id = $1 and contract_id = $2 order by created_at", [contractId])).map((d) => d.custom_attributes),
    copies: {
      contracts: await marked("cm__subscription_contracts", ["custom_attributes", "note"]),
      drafts: await marked("cm__subscription_drafts", ["custom_attributes", "note"]),
      orders: await marked("cm__orders", ["attributes"]),
      // The staff edit's governed request carried the attributes in its parameters, and its stored answer may echo them.
      requests: await marked("cm__gov_requests", ["params", "outcome", "execution_result"]),
      receipts: await marked("cm__gov_receipts", ["detail", "note"]),
      outcomes: await marked("cm__gov_outcome_outbox", ["outcome"]),
    },
  };
}
const NONE = { contracts: 0, drafts: 0, orders: 0, requests: 0, receipts: 0, outcomes: 0 };

describe("an erasure that overlaps a subscription draft", () => {
  test("a draft opened before the erasure commits is wiped by it, and its commit and the next renewal carry nothing", async () => {
    const restore = setLogSink(() => {});
    const { w, contract, checkoutId } = await contractWithAttributes("eraserace1");
    try {
      let erasing!: Promise<unknown>;
      const draft = await withTx(w.t.db, async (tx) => {
        const opened = await openDraft(tx, w.shop.orgId, contract.id, new Date());
        assert.deepEqual(opened.customAttributes, [{ key: "gift_message", value: `${MARK}-staff` }], "the draft copied the contract's attributes");
        // The erasure starts while the draft's transaction is still open: it either finishes or waits for the draft's.
        erasing = erase(w, contract.customerId);
        await settledOrWaiting(w, erasing, 1);
        return opened;
      }, { orgId: w.shop.orgId });
      await erasing;
      const { committed, order } = await commitAndRenew(w, draft, checkoutId);
      assert.equal(committed.version, contract.version + 1, "the draft was committed");
      assert.deepEqual(committed.customAttributes, []);
      assert.deepEqual(order.attributes, [], "the renewal order carries none of the erased attributes");
      const left = await leftovers(w, contract.id);
      assert.deepEqual(left.contract, []);
      assert.ok(left.drafts.every((a) => JSON.stringify(a) === "[]"), JSON.stringify(left.drafts));
      assert.deepEqual(left.copies, NONE);
    } finally { await settleBackgroundEmails(); restore(); await w.t.drop(); }
  });

  test("a draft opened while the erasure runs copies what the erasure left, and its commit and the next renewal carry nothing", async () => {
    const restore = setLogSink(() => {});
    const { w, contract, checkoutId } = await contractWithAttributes("eraserace2");
    try {
      let opening!: Promise<DraftRow>;
      await withTx(w.t.db, async (tx) => {
        await redactCustomer(tx, w.shop.orgId, contract.customerId, { by: "staff", reason: "erasure request" }, true, new Date());
        // The erasure has done its work and not committed: a draft opened now either finishes on what it read or waits for the erasure.
        opening = withTx(w.t.db, (other) => openDraft(other, w.shop.orgId, contract.id, new Date()), { orgId: w.shop.orgId });
        await settledOrWaiting(w, opening, 1);
      }, { orgId: w.shop.orgId });
      const draft = await opening;
      assert.deepEqual(draft.customAttributes, [], "the draft copied the erased contract");
      const { committed, order } = await commitAndRenew(w, draft, checkoutId);
      assert.equal(committed.version, contract.version + 1, "the draft was committed");
      assert.deepEqual(committed.customAttributes, []);
      assert.deepEqual(order.attributes, [], "the renewal order carries none of the erased attributes");
      const left = await leftovers(w, contract.id);
      assert.deepEqual(left.contract, []);
      assert.ok(left.drafts.every((a) => JSON.stringify(a) === "[]"), JSON.stringify(left.drafts));
      assert.deepEqual(left.copies, NONE);
    } finally { await settleBackgroundEmails(); restore(); await w.t.drop(); }
  });
  test("an erasure wipes the governed edits of the person's drafts, and leaves another customer's", async () => {
    const restore = setLogSink(() => {});
    const { w, contract } = await contractWithAttributes("eraserace3");
    try {
      const orgId = w.shop.orgId;
      // Another customer's contract and draft, and a staff edit of that draft: a copy of the person's edit request that names the other draft.
      const other = randomUUID();
      await w.t.pool.query("insert into base.cm__customers (org_id, id, legacy_id, email) values ($1, $2, 990164, 'bystander@example.com')", [orgId, other]);
      const otherContract = randomUUID();
      await w.t.db.insert(subscriptionContracts).values({ ...contract, id: otherContract, legacyId: contract.legacyId + 1000n, customerId: other, stripeSubscriptionId: "sub_bystander", providerSubscriptionId: "sub_bystander", originOrderId: null,
        customAttributes: [{ key: "gift_message", value: "bystander164" }] });
      const otherDraft = randomUUID();
      await w.t.db.insert(subscriptionDrafts).values({ orgId, id: otherDraft, contractId: otherContract, baseVersion: contract.version, status: "open", note: null,
        deliveryPriceMinor: 0n, lines: contract.lines.map((l) => ({ ...l, lineId: randomUUID() })), removedLines: [], customAttributes: [{ key: "gift_message", value: "bystander164" }] });
      await w.t.pool.query(`insert into base.cm__gov_requests select * from jsonb_populate_record(null::base.cm__gov_requests, (select to_jsonb(r) || jsonb_build_object(
          'id', gen_random_uuid(), 'idempotency_key', 'bystander-edit', 'params', jsonb_set(replace(r.params::text, '${MARK}-staff', 'bystander164')::jsonb, '{draftId}', to_jsonb($2::text)))
        from base.cm__gov_requests r where r.org_id = $1 and r.action = 'cm.subscription.draft_edit'))`, [orgId, otherDraft]);
      const edits = async (marker: string) => (await w.t.pool.query("select count(*)::int n from base.cm__gov_requests where org_id = $1 and action = 'cm.subscription.draft_edit' and params::text like $2",
        [orgId, `%${marker}%`])).rows[0].n as number;
      assert.deepEqual([await edits(`${MARK}-staff`), await edits("bystander164")], [1, 1], "the setup made one edit request for each draft");

      await erase(w, contract.customerId);

      assert.deepEqual((await leftovers(w, contract.id)).copies, NONE);
      assert.equal(await edits("bystander164"), 1, "the other customer's edit request keeps its parameters");
      const [kept] = await w.t.db.select().from(subscriptionDrafts).where(and(eq(subscriptionDrafts.orgId, orgId), eq(subscriptionDrafts.id, otherDraft)));
      assert.deepEqual(kept.customAttributes, [{ key: "gift_message", value: "bystander164" }]);
    } finally { await settleBackgroundEmails(); restore(); await w.t.drop(); }
  });

  // An attribute that holds another customer's id (a gift's recipient) makes db/0623 record that customer as the edit request's subject.
  // The request is still an edit of the person's draft, so it goes with their draft; the other customer's own requests stay.
  test("an erasure wipes an edit of the person's draft that names another customer, and keeps that customer's own requests", async () => {
    const restore = setLogSink(() => {});
    const { w, contract, checkoutId } = await contractWithAttributes("eraserace4");
    try {
      const orgId = w.shop.orgId;
      const recipient = randomUUID();
      await w.t.pool.query("insert into base.cm__customers (org_id, id, legacy_id, email) values ($1, $2, 990165, 'recipient@example.com')", [orgId, recipient]);
      const gql = async (query: string, variables: Json) => {
        const res = await w.app.request("/admin/api/2026-10/graphql.json", {
          method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query, variables }),
        });
        const body = (await res.json()) as { data?: any; errors?: unknown[] };
        assert.equal(body.errors, undefined, JSON.stringify(body.errors));
        return body.data;
      };
      const draftId = (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } } }`,
        { id: `gid://shopify/SubscriptionContract/${contract.legacyId}` })).subscriptionContractUpdate.draft.id;
      const gift = [{ key: "gift_recipient_id", value: recipient }, { key: "gift_message", value: `Call buyer race@example.com ${MARK}-gift` }];
      assert.deepEqual((await gql(`mutation($d: ID!, $a: [AttributeInput!]) { subscriptionDraftUpdate(draftId: $d, input: { customAttributes: $a }) { userErrors { message } } }`,
        { d: draftId, a: gift })).subscriptionDraftUpdate.userErrors, []);
      assert.deepEqual((await gql(`mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { userErrors { message } } }`, { d: draftId })).subscriptionDraftCommit.userErrors, []);
      const renewal = `in_race_${randomUUID()}`;
      assert.equal((await deliver(w.app, orgId, stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id: renewal, total: 1800 })))).status, 200);
      const edit = async (marker: string) => (await w.t.pool.query(`select params, subject_customer_ids::text[] subjects from base.cm__gov_requests
        where org_id = $1 and action = 'cm.subscription.draft_edit' and (params::text like $2 or idempotency_key = $3)`, [orgId, `%${marker}%`, marker])).rows;
      const [labelled] = await edit(`${MARK}-gift`);
      assert.deepEqual(labelled.subjects, [recipient], "the setup: the edit request is recorded with the recipient as its subject");
      // Requests that act on the person's contract and renewal order, each naming the recipient: a pause (its answer is the contract, with
      // its attributes) and a new street on the renewal with the recipient's id in address2. Each is wiped by what it acts on.
      assert.equal((await w.admin(`/subscription-contracts/${contract.id}/pause`, { by: "staff" })).status, 200);
      const [renewalOrder] = (await w.t.pool.query("select number from base.cm__orders where org_id = $1 and stripe_invoice_id = $2", [orgId, renewal])).rows;
      const street = { firstName: "Ada", lastName: "Buyer", address1: `164 ${MARK} St`, address2: recipient, city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 1A1" };
      const patched = await w.admin(`/orders/${renewalOrder.number}`, { shippingAddress: street }, "PATCH");
      assert.equal(patched.status, 200, await patched.clone().text());
      const owners = (await w.t.pool.query(`select action, subject_owner_id::text o from base.cm__gov_requests where org_id = $1
        and action in ('cm.subscription.pause', 'cm.order.update') order by created_at`, [orgId])).rows;
      assert.deepEqual(owners.map((r) => r.action), ["cm.subscription.pause", "cm.order.update"]);
      assert.equal(owners[1].o, recipient, "the setup: the address edit's recorded owner is the recipient");

      // The recipient's own request, about nothing of the person's: an edit of another draft that names the recipient.
      await w.t.pool.query(`insert into base.cm__gov_requests select * from jsonb_populate_record(null::base.cm__gov_requests, (select to_jsonb(r) || jsonb_build_object(
          'id', gen_random_uuid(), 'idempotency_key', 'recipient-own', 'params', jsonb_set(replace(r.params::text, '${MARK}-gift', 'bystander165')::jsonb, '{draftId}', to_jsonb(gen_random_uuid()::text)))
        from base.cm__gov_requests r where r.org_id = $1 and r.action = 'cm.subscription.draft_edit' and r.params::text like '%${MARK}-gift%'))`, [orgId]);
      const [own] = await edit("recipient-own");
      assert.deepEqual(own.subjects, [recipient]);

      await erase(w, contract.customerId);

      assert.deepEqual((await leftovers(w, contract.id)).copies, NONE);
      const outboxCopies = (await w.t.pool.query(`select count(*)::int n from base.cm__outbox where org_id = $1 and payload::text like '%${MARK}%'`, [orgId])).rows[0].n;
      assert.equal(outboxCopies, 0, "no queued event keeps the attributes");
      // What stays of the person's edit: the row, its action and its recorded subject; its parameters are the marker.
      const after = await w.t.pool.query(`select params, subject_customer_ids::text[] subjects from base.cm__gov_requests
        where org_id = $1 and action = 'cm.subscription.draft_edit' and subject_customer_ids @> array[$2::uuid]`, [orgId, recipient]);
      assert.deepEqual(after.rows.map((r) => r.params).filter((p) => p.redacted), [{ redacted: true }]);
      const [kept] = await edit("recipient-own");
      assert.deepEqual(kept, own, "the recipient's own request keeps its parameters and subject");
    } finally { await settleBackgroundEmails(); restore(); await w.t.drop(); }
  });
});
