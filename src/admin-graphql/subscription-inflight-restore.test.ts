// A commit clears only restore marks too old for their run to be in flight. Real Admin GraphQL route, Postgres row locks,
// FakeStripe. Weekly contract, 2 Tees at 9.00 plus Courier 5.00; two open drafts, B sets 3 Tees, A sets 1 Tee.
//   in flight      B's Stripe update is on the wire when B's database connection drops; A commits to the end; then B's update reaches Stripe. A must
//                  leave B's mark, so B's restore (or, when that fails too, the next commit) puts back what the contract bills: 1 Tee.
//   dead run       a run that changed Stripe and died long ago (its mark older than the governance window): the next commit sends everything once
//                  and clears the mark, so the commit after it sends nothing.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { stripeEvent } from "../checkout/test-support.ts";
import { orders, sellingPlans, shippingRates, shippingZones, subscriptionContracts, subscriptionDrafts } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

const lost = () => Object.assign(new Error("Stripe down"), { type: "StripeConnectionError" });

describe("Admin GraphQL: a commit leaves another draft's restore mark while its run may be in flight", () => {
  let w: World;
  let restoreLog: () => void;
  let weekly: string;
  let beforeUpdate: ((key: string) => Promise<void>) | null = null;
  const updates: { key: string; items: boolean }[] = [];
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subinflight");
    const update = w.stripe.updateSubscription.bind(w.stripe);
    w.stripe.updateSubscription = async (id, params, key) => {
      await beforeUpdate?.(key);
      updates.push({ key, items: "items" in params });
      return update(id, params, key);
    };
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${plan.legacyId}`;
    const zoneId = randomUUIDv7();
    await w.t.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name: "Canada", countries: ["CA"], regions: [] });
    await w.t.db.insert(shippingRates).values({ orgId: w.shop.orgId, id: randomUUIDv7(), zoneId, name: "Courier", kind: "flat", amountMinor: 500n });
  });
  after(async () => { restoreLog(); await settleBackgroundEmails(); await w.t.drop(); });

  const gql = async (document: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query: document, variables }),
    });
    return (await res.json()) as { data?: any; errors?: any[] };
  };
  const ERRORS = "userErrors { field message code }";
  const COMMIT = `mutation($d: ID!) { subscriptionDraftCommit(draftId: $d) { contract { id } ${ERRORS} } }`;
  const subscribe = async (subscription: string, quantity: number) => {
    const email = `${subscription}@example.com`;
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity, plan: weekly }], email));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email, subscription, invoice: `in_first_${subscription}` }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id, { id: subscription }))).status, 200);
    const [contract] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, subscription));
    return { gid: `gid://shopify/SubscriptionContract/${contract.legacyId}`, id: contract.id, checkoutId: started.checkout.id, subscription };
  };
  type Sub = Awaited<ReturnType<typeof subscribe>>;
  const openDraft = async (s: Sub) => (await gql(`mutation($id: ID!) { subscriptionContractUpdate(contractId: $id) { draft { id } ${ERRORS} } }`, { id: s.gid })).data.subscriptionContractUpdate.draft.id as string;
  const firstLine = async (d: string) => (await gql(`query($id: ID!) { subscriptionDraft(id: $id) { lines(first: 5) { nodes { id } } } }`, { id: d })).data.subscriptionDraft.lines.nodes[0].id as string;
  const setQuantity = async (d: string, q: number) => assert.deepEqual((await gql(`mutation($d: ID!, $l: ID!, $q: Int!) { subscriptionDraftLineUpdate(draftId: $d, lineId: $l, input: { quantity: $q }) { ${ERRORS} } }`, { d, l: await firstLine(d), q })).data.subscriptionDraftLineUpdate.userErrors, []);
  const commitNote = async (s: Sub, text: string) => {
    const d = await openDraft(s);
    assert.deepEqual((await gql(`mutation($d: ID!, $n: String!) { subscriptionDraftUpdate(draftId: $d, input: { note: $n }) { draft { id } ${ERRORS} } }`, { d, n: text })).data.subscriptionDraftUpdate.userErrors, []);
    assert.deepEqual((await gql(COMMIT, { d })).data.subscriptionDraftCommit.userErrors, []);
  };
  const productName = (id: string) => ((w.stripe.products.find((p) => p.id === id)?.params ?? w.stripe.sessionProducts.get(id)) as { name?: string } | undefined)?.name;
  const held = (s: Sub) => (w.stripe.subscriptionObjects.get(s.subscription) as any).items.data.map((i: Json) => [productName(i.price.product), i.quantity, i.price.unit_amount]);
  const idleTxPids = async () => ((await w.t.db.execute(sql`select pid from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state like 'idle in transaction%'`)).rows as { pid: number }[]).map((r) => r.pid);
  const dropConnection = async () => {
    const pids = await idleTxPids();
    assert.equal(pids.length, 1);
    await w.t.db.execute(sql`select pg_terminate_backend(${pids[0]})`);
  };
  const commitUpdate = (key: string) => key.startsWith("sub-draft-commit-") && !key.includes("-restore");
  const marks = async (s: Sub) => (await w.t.db.select({ due: subscriptionDrafts.stripeRestoreDueAt }).from(subscriptionDrafts).where(eq(subscriptionDrafts.contractId, s.id))).filter((r) => r.due).length;
  let n = 0;
  const renew = async (s: Sub) => {
    const id = `in_subinflight_${++n}`;
    const bill = w.stripe.cycleInvoice(s.subscription, () => 1000);
    const base = invoiceObject(w, s.checkoutId, { id, subscription: s.subscription, total: bill.total, tax: bill.tax, intent: `pi_${id}` });
    const period = base.lines.data[0].period;
    const inv = { ...base, total_discount_amounts: bill.discount ? [{ amount: bill.discount, discount: "di_fake" }] : [], lines: { data: bill.lines.map((l) => ({ ...l, period })) } };
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", inv))).status, 200);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, id)));
    return { total: Number(order.totalMinor), stripeTotal: bill.total, hold: order.holdReason };
  };

  // B's commit sends its update; on the wire B's connection drops, A commits to the end, then (`then`) B's update reaches Stripe.
  const race = async (then: () => void = () => {}) => {
    const s = await subscribe(`sub_inflight_${++n}`, 2);
    const dA = await openDraft(s);
    const dB = await openDraft(s);
    await setQuantity(dB, 3);
    await setQuantity(dA, 1);
    beforeUpdate = async (key) => {
      if (!commitUpdate(key)) return;
      beforeUpdate = null;
      await dropConnection();
      assert.deepEqual((await gql(COMMIT, { d: dA })).data.subscriptionDraftCommit.userErrors, []);
      then();
    };
    const b = await gql(COMMIT, { d: dB });
    beforeUpdate = null;
    assert.equal(b.data?.subscriptionDraftCommit ?? null, null);
    assert.deepEqual((await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.id, s.id)))[0].lines.map((l) => [l.productTitle, l.quantity]), [["Tee", 1]]);
    return s;
  };

  test("B's restore puts back what A committed", async () => {
    const s = await race();
    assert.deepEqual(held(s), [["Tee", 1, 900], ["Courier", 1, 500]]);
    assert.deepEqual(await renew(s), { total: 1540, stripeTotal: 1540, hold: null });
  });

  test("B's restore fails too: B's mark stays, and the next note-only commit puts back what the contract bills", async () => {
    const s = await race(() => { beforeUpdate = async (k) => { if (k.includes("-restore")) throw lost(); }; });
    assert.deepEqual(held(s), [["Tee", 3, 900], ["Courier", 1, 500]]);
    assert.equal(await marks(s), 1);
    await commitNote(s, "door");
    assert.deepEqual(held(s), [["Tee", 1, 900], ["Courier", 1, 500]]);
    assert.deepEqual(await renew(s), { total: 1540, stripeTotal: 1540, hold: null });
  });

  test("a commit long after a dead run clears its mark and sends everything once", async () => {
    const s = await subscribe(`sub_inflight_${++n}`, 2);
    const dB = await openDraft(s);
    await setQuantity(dB, 3);
    beforeUpdate = async (key) => {
      if (!commitUpdate(key)) return;
      await dropConnection();
      beforeUpdate = async (k) => { if (k.includes("-restore")) throw lost(); };
    };
    await gql(COMMIT, { d: dB });
    beforeUpdate = null;
    assert.deepEqual(held(s), [["Tee", 3, 900], ["Courier", 1, 500]]);
    await w.t.db.update(subscriptionDrafts).set({ stripeRestoreDueAt: sql`${subscriptionDrafts.stripeRestoreDueAt} - interval '10 minutes'` })
      .where(eq(subscriptionDrafts.contractId, s.id));
    assert.equal(await marks(s), 1);
    updates.length = 0;
    await commitNote(s, "porch");
    assert.deepEqual(updates.map((u) => u.items), [true]);
    assert.deepEqual(held(s), [["Tee", 2, 900], ["Courier", 1, 500]]);
    assert.equal(await marks(s), 0);
    updates.length = 0;
    await commitNote(s, "gate");
    assert.deepEqual(updates, []);
    assert.deepEqual(await renew(s), { total: 2530, stripeTotal: 2530, hold: null });
  });
});
