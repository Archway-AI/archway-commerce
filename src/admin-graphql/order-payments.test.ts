import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { setup } from "../checkout/manual-capture-test-support.ts";
import { beginCheckout, deliver, seedShop, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { postEntryIn } from "../customer/store-credit.ts";
import { holdStoreCreditTender } from "../customer/store-credit-tender.ts";
import { withTx } from "../db/client.ts";
import { checkouts, customers, govRequests, orderLines, orders, outbox, paymentTransactions } from "../db/schema.ts";
import { issueGiftCard } from "../giftcards/store.ts";
import { holdTender } from "../giftcards/tender.ts";
import { createKey } from "../governance/keys.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { readCaptureBalance } from "../orders/capture.ts";
import { editOrder } from "../orders/edit.ts";
import type { Json } from "../orders/test-support.ts";
import { adminGid } from "./gids.ts";
import { adminGraphqlRoutes } from "./routes.ts";

const money = "{ presentmentMoney { amount currencyCode } shopMoney { amount currencyCode } }";
const fields = `id kind status test manualPaymentGateway multiCapturable paymentId manuallyCapturable
  authorizationExpiresAt amountSet ${money} totalUnsettledSet ${money}`;
const payload = `transaction { ${fields} parentTransaction { ${fields} }
  order { id capturable totalCapturableSet ${money} displayFinancialStatus transactions(capturable:false) { kind } } }
  userErrors { code field message }`;
const capture = `mutation($input:OrderCaptureInput!) { result:orderCapture(input:$input) { ${payload} } }`;
const voidTx = `mutation($parentTransactionId:ID!) { result:transactionVoid(parentTransactionId:$parentTransactionId) { ${payload} } }`;
const show = `query($id:ID!) { order(id:$id) { id capturable totalCapturableSet ${money}
  transactions(capturable:true, first:1) { ${fields} }
  open:transactions(manuallyResolvable:true) { id } closed:transactions(manuallyResolvable:false) { id } } }`;
const node = `query($id:ID!) { node(id:$id) { ... on OrderTransaction { ${fields} order { id } parentTransaction { id } } } }`;

async function authorized(t: TestContext, mixed = false) {
  const { app, db, deps, orgId, shop, stripe } = await setup(t);
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 2 }]);
  if (mixed) {
    // Reserve both tenders in their real ledgers before the fake gateway authorizes its share.
    await withTx(db, async tx => {
      const { card } = await issueGiftCard(tx, orgId, {
        initialMinor: 300, currency: "CAD", codeSha256: null, lastCharacters: null, expiresAt: null, note: null,
      }, "test", randomUUID());
      assert.ok(await holdTender(tx, orgId, checkout.id, [{ ...card, amount: 300n }]));
      const customerId = randomUUID();
      await tx.insert(customers).values({ orgId, id: customerId, legacyId: 789n, email: "credit@example.invalid" });
      await postEntryIn(tx, orgId, customerId, "credit", { creditAmount: { amount: "2.00", currencyCode: "CAD" } }, randomUUID(), "CAD");
      assert.ok(await holdStoreCreditTender(tx, orgId, checkout.id, customerId, "CAD", 200n));
      await tx.update(checkouts).set({ giftCardMinor: 300n, storeCreditMinor: 200n }).where(eq(checkouts.id, checkout.id));
    }, { orgId });
  }
  const session = sessionObject({ checkoutId: checkout.id, orgId, sessionId, amountTotal: mixed ? 2000 : 2500, paymentStatus: "unpaid" });
  stripe.authorize(session);
  assert.equal((await deliver(app, orgId, stripeEvent("checkout.session.completed", session))).status, 200);
  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  const [parent] = await db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, order.id));
  stripe.cancelPaymentIntent = async (id, key) => {
    assert.ok(key);
    assert.equal(id, session.payment_intent);
    assert.equal(stripe.status, "requires_capture");
    stripe.canceledIntents.push(id);
    stripe.status = "canceled";
    stripe.capturable = 0;
    return { id, status: "canceled", amount: session.amount_total, currency: session.currency, livemode: false, metadata: session.metadata };
  };
  const shared = { token: "shared-admin", orgId, writes: true };
  const runtime = runtimeFor(db, standaloneGovernance(db), { stripe, checkout: deps });
  const admin = adminGraphqlRoutes(db, { runtime, shared });
  const person = await createKey(db, { orgId, kind: "person", role: "owner", display: "Owner" });
  const gql = async (query: string, variables: Json, requestKey: string | null = randomUUID(), who = person.key) => {
    const res = await admin.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": who,
        ...(requestKey !== null && { "idempotency-key": requestKey }) }, body: JSON.stringify({ query, variables }),
    });
    const body = await res.json() as Json;
    assert.equal(res.status, 200, JSON.stringify(body));
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return { data: body.data, request: res.headers.get("x-governance-request") };
  };
  const id = adminGid("Order", order.legacyId);
  const parentTransactionId = adminGid("OrderTransaction", parent.id);
  const input = { id, parentTransactionId, amount: "25.00", currency: "CAD", finalCapture: false };
  return { db, orgId, order, stripe, gql, input, shared, person };
}

for (const scenario of ["capture", "void", "lost capture"] as const) {
  test(`Admin 2026-10 ${scenario} replays one authorization settlement and its governed receipt`, async t => {
    const { db, gql, order, input, stripe } = await authorized(t);
    const { id, parentTransactionId } = input;
    const before = (await gql(show, { id })).data.order;
    assert.equal(before.capturable, true);
    assert.equal(Number(before.totalCapturableSet.presentmentMoney.amount), 25);
    assert.deepEqual(before.open, [{ id: parentTransactionId }]);
    assert.deepEqual(before.closed, []);
    const [parent] = before.transactions;
    assert.equal(parent.id, parentTransactionId);
    assert.equal(parent.kind, "AUTHORIZATION");
    assert.equal(Date.parse(parent.authorizationExpiresAt), order.authorizationExpiresAt?.getTime());
    assert.equal(parent.manuallyCapturable, true);
    assert.equal(parent.multiCapturable, false);
    assert.equal(parent.manualPaymentGateway, false);
    assert.equal(parent.test, true);
    assert.equal(parent.paymentId, order.providerPaymentId);
    assert.deepEqual(parent.totalUnsettledSet, parent.amountSet);
    const verb = scenario === "void" ? "void" : "capture";
    const key = randomUUID();
    const settle = () => verb === "capture" ? gql(capture, { input }, key) : gql(voidTx, { parentTransactionId }, key);
    if (scenario === "lost capture") {
      stripe.loseResponse = true;
      assert.equal((await settle()).data.result.userErrors.length, 1);
      const [request] = await db.select().from(govRequests).where(eq(govRequests.action, "cm.orders.capture"));
      assert.equal(request.status, "outcome_unknown");
      const pending = (await gql(node, { id: parentTransactionId })).data.node;
      assert.equal(pending.manuallyCapturable, false);
      assert.deepEqual(pending.totalUnsettledSet, parent.amountSet);
      // Only the original request can reconcile this provider operation.
      assert.equal((await gql(capture, { input })).data.result.userErrors[0].code, "INVALID");
      assert.equal((await gql(voidTx, { parentTransactionId })).data.result.userErrors[0].code, "AUTH_NOT_VOIDABLE");
    }
    const first = await settle();
    assert.deepEqual(first.data.result.userErrors, []);
    const tx = first.data.result.transaction;
    assert.equal(tx.kind, verb.toUpperCase());
    assert.equal(tx.status, "SUCCESS");
    assert.equal(Number(tx.amountSet.presentmentMoney.amount), verb === "capture" ? 25 : 0);
    assert.equal(tx.amountSet.presentmentMoney.currencyCode, "CAD");
    assert.equal(Number(tx.parentTransaction.amountSet.presentmentMoney.amount), 25);
    assert.equal(tx.order.id, id);
    assert.equal(tx.order.displayFinancialStatus, verb === "capture" ? "PAID" : "VOIDED");
    assert.equal(tx.order.capturable, false);
    assert.equal(Number(tx.order.totalCapturableSet.presentmentMoney.amount), 0);
    assert.deepEqual(tx.order.transactions.map((row: Json) => row.kind).sort(), ["AUTHORIZATION", tx.kind]);
    assert.deepEqual(tx.parentTransaction, { ...parent, manuallyCapturable: false, totalUnsettledSet: null });
    const direct = (await gql(node, { id: tx.id })).data.node;
    assert.deepEqual(direct, { ...tx, order: { id }, parentTransaction: { id: parentTransactionId } });
    const replay = await settle();
    assert.deepEqual(replay, first);
    const requests = await db.select().from(govRequests).where(eq(govRequests.action, `cm.orders.${verb}`));
    assert.deepEqual(requests.map(row => row.status), ["executed"]);
    assert.equal(first.request, requests[0].id);
    if (verb === "capture") {
      const mismatch = await gql(capture, { input: { ...input, finalCapture: true } }, key);
      assert.equal(mismatch.data.result.userErrors[0].code, "IDEMPOTENCY_KEY_PARAMETER_MISMATCH");
    }
    assert.equal((await gql(voidTx, { parentTransactionId })).data.result.userErrors[0].code, "AUTH_NOT_VOIDABLE");
    assert.equal((await gql(voidTx, { parentTransactionId: tx.id })).data.result.userErrors[0].code, "AUTH_NOT_SUCCESSFUL");
    const rows = await db.select().from(paymentTransactions).where(eq(paymentTransactions.kind, verb));
    assert.deepEqual(rows.map(row => row.amountMinor), [2500n]);
    assert.equal((await db.select().from(outbox).where(eq(outbox.topic, verb === "capture" ? "orders/paid" : "orders/cancelled"))).length, 1);
    assert.deepEqual(stripe.captured, verb === "capture" ? [2500] : []);
    assert.deepEqual(stripe.canceledIntents, verb === "void" ? [order.providerPaymentId] : []);
  });
}

test("Admin 2026-10 settlement rejects cross-tenant and malformed references, inexact money and unnamed actors", async t => {
  const { db, stripe, input, shared, gql, person, orgId } = await authorized(t);
  const { parentTransactionId } = input;
  const agent = await createKey(db, { orgId, kind: "agent", onBehalfOf: person.id, display: "Delegated agent" });
  assert.equal((await gql(capture, { input }, randomUUID(), agent.key)).data.result.userErrors[0].code, "ACCESS_DENIED");
  const other = await seedShop(db);
  const { key } = await createKey(db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other" });
  assert.equal((await gql(node, { id: parentTransactionId }, null, key)).data.node, null);
  assert.equal((await gql(voidTx, { parentTransactionId }, randomUUID(), key)).data.result.userErrors[0].code, "TRANSACTION_NOT_FOUND");
  assert.equal((await gql(voidTx, { parentTransactionId }, randomUUID(), shared.token)).data.result.userErrors[0].code, "GENERIC_ERROR");
  assert.equal((await gql(capture, { input }, null)).data.result.userErrors[0].code, "INVALID");
  for (const patch of [{ id: adminGid("Order", randomUUID()) }, { parentTransactionId: input.id }, { currency: "USD" },
    ...["25.001", "25.01", "0", "-25"].map(amount => ({ amount }))]) {
    const { result } = (await gql(capture, { input: { ...input, ...patch } })).data;
    assert.equal(result.transaction, null);
    assert.equal(result.userErrors.length, 1);
  }
  assert.deepEqual(await db.select().from(govRequests), []);
  assert.deepEqual(stripe.captured, []);
  assert.deepEqual(stripe.canceledIntents, []);
});

test("Admin 2026-10 multi-currency capture requires the presentment currency and keeps frozen shop money", async t => {
  const { db, order, stripe, input, gql } = await authorized(t);
  await db.update(orders).set({
    shopCurrency: "USD", exchangeRate: "1.25", shopSubtotalMinor: 1600n, shopDiscountMinor: 0n,
    shopShippingMinor: 400n, shopTaxMinor: 0n, shopTotalMinor: 2000n,
  }).where(eq(orders.id, order.id));
  for (const currency of [undefined, null, "USD"]) {
    const { result } = (await gql(capture, { input: { ...input, currency } })).data;
    assert.deepEqual(result.userErrors[0].field, ["input", "currency"]);
  }
  assert.deepEqual(stripe.captured, []);
  const { result } = (await gql(capture, { input })).data;
  assert.deepEqual(result.userErrors, []);
  assert.deepEqual(result.transaction.amountSet, result.transaction.parentTransaction.amountSet);
  const direct = (await gql(node, { id: result.transaction.id })).data.node;
  assert.deepEqual(direct.amountSet, result.transaction.amountSet);
  const { presentmentMoney, shopMoney } = result.transaction.amountSet;
  assert.deepEqual([presentmentMoney.currencyCode, Number(presentmentMoney.amount)], ["CAD", 25]);
  assert.deepEqual([shopMoney.currencyCode, Number(shopMoney.amount)], ["USD", 20]);
  assert.deepEqual(stripe.captured, [2500]);
});

test("Admin 2026-10 an expired authorization cannot be captured", async t => {
  const { db, order, stripe, input, gql } = await authorized(t);
  await db.update(orders).set({ authorizationExpiresAt: new Date(Date.now() - 1000) }).where(eq(orders.id, order.id));
  const read = (await gql(show, { id: input.id })).data.order;
  assert.equal(read.capturable, false);
  assert.deepEqual(read.transactions, []);
  assert.equal(Number(read.totalCapturableSet.presentmentMoney.amount), 0);
  assert.equal((await gql(capture, { input })).data.result.userErrors[0].code, "INVALID");
  assert.deepEqual(stripe.captured, []);
});

test("Admin 2026-10 a named staff capture waits for approval and reuses the pending receipt", async t => {
  const { db, orgId, stripe, input, gql } = await authorized(t);
  const staff = await createKey(db, { orgId, kind: "person", role: "staff", display: "Order staff" });
  const key = randomUUID();
  const pending = await gql(capture, { input }, key, staff.key);
  assert.equal(pending.data.result.userErrors[0].code, "PENDING_APPROVAL");
  assert.equal(pending.data.result.transaction, null);
  assert.deepEqual(await gql(capture, { input }, key, staff.key), pending);
  const requests = await db.select().from(govRequests).where(eq(govRequests.action, "cm.orders.capture"));
  assert.deepEqual(requests.map(row => row.id), [pending.request]);
  assert.equal(requests[0].requesterId, staff.id);
  assert.deepEqual(stripe.captured, []);
});

test("Admin 2026-10 only the edited balance after gift and store credit holds is capturable", async t => {
  const { db, orgId, order, stripe, gql, input } = await authorized(t, true);
  const read = async () => (await gql(show, { id: input.id })).data.order;
  assert.equal(Number((await read()).totalCapturableSet.presentmentMoney.amount), 20);
  const [line] = await db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
  await editOrder(db, stripe, orgId, order.id, { by: "staff", note: "Remove one unit",
    ops: [{ op: "set_quantity", lineId: line.id, quantity: 1 }] }, new Date());
  await withTx(db, async tx => {
    assert.equal(await readCaptureBalance(tx, order), 1000n);
    assert.equal(await readCaptureBalance(tx, { ...order, paymentProvider: "nmi" }), 0n);
    assert.equal(await readCaptureBalance(tx, { ...order, taxProvider: "stripe_tax" }), 0n);
    // The reduction and holds exhaust, exceed, or leave more than the authorization covers.
    for (const totalMinor of [1500n, 1400n, 3600n]) {
      assert.equal(await readCaptureBalance(tx, { ...order, totalMinor }), 0n);
    }
  }, { orgId, accessMode: "read only" });
  const edited = await read();
  assert.equal(Number(edited.totalCapturableSet.presentmentMoney.amount), 10);
  assert.equal(Number(edited.transactions[0].totalUnsettledSet.presentmentMoney.amount), 20);
  const { result } = (await gql(capture, { input: { ...input, amount: "10.00", finalCapture: true } })).data;
  assert.deepEqual(result.userErrors, []);
  assert.deepEqual(stripe.captured, [1000]);
  const [paid] = await db.select().from(orders).where(eq(orders.id, order.id));
  assert.equal(paid.capturedMinor, 1500n);
});

test("Admin 2026-10 permits a final partial capture only after a documented reduction", async t => {
  const { db, orgId, order, stripe, gql, input } = await authorized(t);
  const partial = () => gql(capture, { input: { ...input, amount: "15", finalCapture: true } });
  assert.equal((await partial()).data.result.userErrors.length, 1);
  assert.deepEqual(stripe.captured, []);
  const [line] = await db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
  await editOrder(db, stripe, orgId, order.id, { by: "staff", note: "Remove one unit",
    ops: [{ op: "set_quantity", lineId: line.id, quantity: 1 }] }, new Date());
  const read = (await gql(show, { id: input.id })).data.order;
  assert.equal(read.capturable, true);
  assert.equal(Number(read.totalCapturableSet.presentmentMoney.amount), 15);
  assert.equal(Number(read.transactions[0].totalUnsettledSet.presentmentMoney.amount), 25);
  assert.deepEqual((await gql(capture, { input })).data.result.userErrors[0].field, ["input", "amount"]);
  assert.deepEqual(stripe.captured, []);
  const { result } = (await partial()).data;
  assert.deepEqual(result.userErrors, []);
  assert.equal(Number(result.transaction.amountSet.presentmentMoney.amount), 15);
  assert.equal(Number(result.transaction.parentTransaction.amountSet.presentmentMoney.amount), 25);
  assert.deepEqual(stripe.captured, [1500]);
});
