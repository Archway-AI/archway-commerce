import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID, randomUUIDv7 } from "node:crypto";
import { test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { adminRoutes } from "../admin/routes.ts";
import { settleBraintreeCheckout } from "../checkout/braintree.ts";
import { checkoutDepsFor } from "../checkout/config.ts";
import { FakeStripe, newCart, seedShop, testApp } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import {
  agentPaymentAttempts,
  carts,
  checkouts,
  inventoryLevels,
  inventoryReservations,
  orders,
  paymentAccounts,
  paymentSnapshots,
  paymentTransactions,
  providerEvents,
  providerOperations,
  refunds,
  shops,
  variants,
} from "../db/schema.ts";
import { createKey, ROLE_PRESETS } from "../governance/keys.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { pollPayPalOperations } from "../ops/provider-replay-worker.ts";
import { captureAuthorizedOrder, voidAuthorizedOrder } from "../orders/capture.ts";
import { createApp } from "../server.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { settingsFromEnv } from "../shop/settings.ts";
import { registerMerchantAccount, registerPaymentAccount } from "./accounts.ts";
import { adyenGateway } from "./adyen-adapter.ts";
import { braintreeGateway } from "./braintree-adapter.ts";
import { BRAINTREE_AMBIGUOUS_REFUND_ERROR, braintreeRefundOrderId, digest } from "./braintree-operations.ts";
import { BRAINTREE_SETTLEMENT_DECLINED_ERROR, pollBraintreeTransactions } from "./braintree-poller.ts";
import { LATE_CREDIT_AFTER_FAILED_REFUND_ERROR, settleDirectRefund } from "./braintree-settlement.ts";
import { applyGatewayCheckout } from "./gateway-settlement.ts";
import { FakeBraintree } from "./fake-braintree.ts";
import { FakePayPal } from "./fake-paypal.ts";
import { pollGatewayOperations } from "./gateway-replay.ts";
import {
  createPayPalGateway,
  PAYPAL_AMBIGUOUS_REFUND_ERROR,
  PAYPAL_CAPTURE_PENDING_ERROR,
  PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
  PAYPAL_REFUND_FAILED_ERROR,
  paypalAmbiguousCandidatesSnapshotId,
  paypalOperationDigest,
  paypalRefundAttemptCustomId,
  paypalRequestSnapshotId,
  RECONCILED_REFUND_FAILED_ERROR,
  RECONCILED_REFUND_PENDING_ERROR,
  RECONCILED_VOID_PENDING_ERROR,
} from "./paypal-adapter.ts";
import { PayPalClient } from "./paypal-client.ts";
import type { PaymentGatewayPort } from "./port.ts";
import {
  CHECKOUT_RELEASE_FAILED_ERROR,
  CONFIRMED_CHECKOUT_UNSETTLED_REASON,
  encodeOperationId,
  listPaymentReconciliationItems,
  REVERSAL_CLAIM_OPERATION,
  reconciliationAuditSnapshotId,
  reconciliationReversalAttemptSnapshotId,
  reversalClaimKey,
  reversalOperationKey,
  type ReconciliationItem,
  type ReconciliationListResponse,
} from "./reconciliation-api.ts";

const call = { timeoutMs: 2_000, retries: 0 } as const;

async function reconciliationFixture(t: TestContext, tag: string) {
  const { admin: { db: adminDb }, app: { db: appDb } } = await restrictedTestDatabase(t, tag);
  const previousSecret = process.env.ARCHWAY_SECRETS_KEY;
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  t.after(() => {
    if (previousSecret === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = previousSecret;
  });

  const shopA = await seedShop(adminDb, { stockA: 10, stockB: 10 });
  const shopB = await seedShop(adminDb, { stockA: 10, stockB: 10 });

  const ppMerchantRef = "PP_RECON_SELLER";
  const [ppAccount] = await adminDb.insert(paymentAccounts).values({
    orgId: shopA.orgId,
    id: randomUUIDv7(),
    paymentProvider: "paypal",
    merchantRef: ppMerchantRef,
    authMode: "oauth_partner",
    live: false,
    accepting: true,
    chargesEnabled: true,
  }).returning();
  const ppMerchant = await withOrg(shopA.orgId, () => registerMerchantAccount(adminDb, shopA.orgId, {
    providerAccountId: ppAccount.id,
    externalRef: ppMerchantRef,
    currency: "CAD",
    isDefault: true,
  }));
  await adminDb.update(shops)
    .set({ defaultPaymentProvider: "paypal", defaultPaymentAccountId: ppAccount.id })
    .where(eq(shops.orgId, shopA.orgId));

  let clock = Date.now();
  const now = () => clock;
  const fakePayPal = new FakePayPal(now);
  let paypalMutator: ((url: string, body: { purchase_units: { shipping?: object }[] }) => void) | undefined;
  const paypalFetch: typeof fetch = async (input, init) => {
    const res = await fakePayPal.fetch(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (paypalMutator && (url.endsWith("/capture") || url.endsWith("/authorize")) && res.ok) {
      const body = await res.json() as { purchase_units: { shipping?: object }[] };
      paypalMutator(url, body);
      return Response.json(body, { status: res.status });
    }
    return res;
  };
  const ppRoute = {
    orgId: shopA.orgId,
    paymentProvider: "paypal" as const,
    accountId: ppAccount.id,
    merchantAccountId: ppMerchant.id,
    live: false,
  };
  const makePayPalGateway = () => createPayPalGateway(
    ppRoute,
    new PayPalClient({ clientId: "platform", clientSecret: "test-only", merchantId: ppMerchantRef, fetch: paypalFetch, now }),
    { db: appDb, now },
  );

  const btCredentials = {
    merchantId: "bt_recon_merchant",
    merchantAccountId: "bt_recon_cad",
    privateKey: "bt_recon_private",
    publicKey: "bt_recon_public",
    environment: "sandbox" as const,
  };
  const btAccount = await withOrg(shopA.orgId, () => registerPaymentAccount(adminDb, shopA.orgId, {
    paymentProvider: "braintree",
    merchantRef: btCredentials.merchantId,
    live: false,
    accepting: true,
  }));
  const btMerchant = await withOrg(shopA.orgId, () => registerMerchantAccount(adminDb, shopA.orgId, {
    providerAccountId: btAccount.id,
    externalRef: btCredentials.merchantAccountId,
    currency: "CAD",
    isDefault: true,
  }));
  const fakeBraintree = new FakeBraintree(btCredentials.merchantAccountId, "CAD");
  const btRoute = {
    orgId: shopA.orgId,
    paymentProvider: "braintree" as const,
    accountId: btAccount.id,
    merchantAccountId: btMerchant.id,
    live: false,
  };
  const btGateway = braintreeGateway(appDb, btRoute, btCredentials, { gateway: fakeBraintree });

  const stripeAccount = await withOrg(shopA.orgId, () => registerPaymentAccount(adminDb, shopA.orgId, {
    paymentProvider: "stripe",
    merchantRef: "acct_recon_test",
    live: false,
    accepting: true,
  }));
  const stripeMerchant = await withOrg(shopA.orgId, () => registerMerchantAccount(adminDb, shopA.orgId, {
    providerAccountId: stripeAccount.id,
    externalRef: "acct_recon_test",
    currency: "CAD",
    isDefault: true,
  }));

  const [ppAccountB] = await adminDb.insert(paymentAccounts).values({
    orgId: shopB.orgId,
    id: randomUUIDv7(),
    paymentProvider: "paypal",
    merchantRef: "PP_SHOP_B_SELLER",
    authMode: "oauth_partner",
    live: false,
    accepting: true,
    chargesEnabled: true,
  }).returning();
  const ppMerchantB = await withOrg(shopB.orgId, () => registerMerchantAccount(adminDb, shopB.orgId, {
    providerAccountId: ppAccountB.id,
    externalRef: "PP_SHOP_B_SELLER",
    currency: "CAD",
    isDefault: true,
  }));

  const registryOverrides = new Map<string, PaymentGatewayPort>();
  const registryMap = (): Map<string, PaymentGatewayPort> => {
    const map = new Map<string, PaymentGatewayPort>([
      [ppMerchant.id, makePayPalGateway()],
      [btMerchant.id, btGateway],
    ]);
    for (const [k, v] of registryOverrides) map.set(k, v);
    return map;
  };

  const env = {
    PAYPAL_PARTNER_BN_CODE: "BN",
    PAYPAL_PARTNER_TEST_CLIENT_ID: "platform",
    PAYPAL_PARTNER_TEST_CLIENT_SECRET: "test-only",
    PAYPAL_PARTNER_MERCHANT_ID_TEST: "partner",
    PAYPAL_PARTNER_WEBHOOK_ID_TEST: "partner_hook",
  };
  const settings = settingsFromEnv({ PAYMENTS_PRIMARY_PROVIDER: "paypal" });
  const payments = paymentsFromSettings(settings, env, [], shopA.orgId);
  const deps = {
    ...checkoutDepsFor(env, settings, payments),
    paymentsShop: shopA.orgId,
    paypalPrimary: true,
    paypal: { accountId: ppAccount.id, clientId: "platform", merchantId: ppMerchantRef, live: false },
    registry: () => registryMap(),
    scheduledRegistry: async () => registryMap(),
  };

  const app = await createApp(appDb, deps);
  const checkoutApp = testApp(adminDb, deps);

  const ownerAKey = testKey("recon-owner-a");
  await seedKey(adminDb, shopA.orgId, ownerAKey);
  const staffA = await createKey(adminDb, { orgId: shopA.orgId, kind: "person", role: "staff", display: "Sam Staff" });
  const agentA = await createKey(adminDb, { orgId: shopA.orgId, kind: "agent", display: "Ops Agent", onBehalfOf: staffA.id });
  const readOnlyStaffA = await createKey(adminDb, {
    orgId: shopA.orgId,
    kind: "person",
    role: "staff",
    display: "ReadOnly Support",
    access: ROLE_PRESETS.support_readonly,
  });
  const ownerBKey = testKey("recon-owner-b");
  await seedKey(adminDb, shopB.orgId, ownerBKey);

  async function placePayPalOrder(totalMinor = 2500n) {
    const gw = makePayPalGateway();
    const sess = await gw.createSession({
      key: `pp-sess-${randomUUID()}`,
      checkoutId: randomUUID(),
      snapshotId: "snap",
      method: "paypal",
      capture: "auto",
      amount: { currency: "CAD", minor: totalMinor },
      returnUrl: "https://shop.example/return",
    }, call);
    assert.ok(sess.ok);
    fakePayPal.approve(sess.value.id);
    const paid = await gw.confirm({ key: `pp-conf-${randomUUID()}`, sessionId: sess.value.id, token: sess.value.id }, call);
    assert.ok(paid.ok && paid.value.paymentId && paid.value.chargeId);
    const orderId = randomUUID();
    const orderNum = Math.floor(Math.random() * 900_000) + 1000;
    const createdAt = new Date(now());
    await adminDb.insert(orders).values({
      orgId: shopA.orgId,
      id: orderId,
      legacyId: BigInt(orderNum),
      number: orderNum,
      displayName: `#${orderNum}`,
      status: "open",
      financialStatus: "paid",
      fulfillmentStatus: "unfulfilled",
      currency: "CAD",
      subtotalMinor: totalMinor,
      discountMinor: 0n,
      shippingMinor: 0n,
      taxMinor: 0n,
      totalMinor,
      capturedMinor: totalMinor,
      refundedMinor: 0n,
      paymentProvider: "paypal",
      providerAccountId: ppAccount.id,
      merchantAccountId: ppMerchant.id,
      providerSessionId: sess.value.id,
      providerPaymentId: paid.value.paymentId,
      providerChargeId: paid.value.chargeId,
      providerAmountTotalMinor: totalMinor,
      email: "buyer@example.org",
      placedAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    });
    await adminDb.insert(paymentTransactions).values({
      orgId: shopA.orgId,
      id: randomUUID(),
      orderId,
      provider: "paypal",
      providerAccountId: ppAccount.id,
      merchantAccountId: ppMerchant.id,
      providerPaymentId: paid.value.paymentId,
      providerChargeId: paid.value.chargeId,
      providerObjectId: paid.value.paymentId,
      kind: "sale",
      status: "succeeded",
      amountMinor: totalMinor,
      currency: "CAD",
      providerCurrency: "CAD",
      providerEventId: `sale:${orderId}`,
      createdAt,
    });
    return { orderId, orderNum, captureId: paid.value.chargeId, paymentId: paid.value.paymentId };
  }

  async function placeBraintreeOrder(totalMinor = 2500n) {
    const checkoutId = randomUUID();
    const cart = await newCart(shopA, [{ variant: shopA.B, quantity: 1 }]);
    const createdAt = new Date(now());
    await adminDb.insert(checkouts).values({
      orgId: shopA.orgId,
      id: checkoutId,
      cartId: cart.id,
      cartVersion: 1,
      status: "open",
      currency: "CAD",
      subtotalMinor: totalMinor,
      totalMinor,
      lines: [],
      paymentProvider: "braintree",
      providerAccountId: btAccount.id,
      merchantAccountId: btMerchant.id,
      expiresAt: new Date(now() + 3600_000),
      createdAt,
    });
    const sess = await btGateway.createSession({
      key: `bt-sess-${checkoutId}`,
      checkoutId,
      snapshotId: checkoutId,
      method: "embedded",
      capture: "auto",
      amount: { currency: "CAD", minor: totalMinor },
      returnUrl: "https://shop.example/return",
    }, call);
    assert.ok(sess.ok);
    const confirmed = await btGateway.confirm({
      key: `bt-conf-${checkoutId}`,
      sessionId: sess.value.id,
      token: fakeBraintree.nonce("card"),
    }, call);
    assert.ok(confirmed.ok && confirmed.value.paymentId);
    fakeBraintree.settle(confirmed.value.paymentId);
    const orderId = randomUUID();
    const orderNum = Math.floor(Math.random() * 900_000) + 1000;
    await adminDb.insert(orders).values({
      orgId: shopA.orgId,
      id: orderId,
      legacyId: BigInt(orderNum),
      number: orderNum,
      displayName: `#${orderNum}`,
      checkoutId,
      status: "open",
      financialStatus: "paid",
      fulfillmentStatus: "unfulfilled",
      currency: "CAD",
      subtotalMinor: totalMinor,
      discountMinor: 0n,
      shippingMinor: 0n,
      taxMinor: 0n,
      totalMinor,
      capturedMinor: totalMinor,
      refundedMinor: 0n,
      paymentProvider: "braintree",
      providerAccountId: btAccount.id,
      merchantAccountId: btMerchant.id,
      providerSessionId: sess.value.id,
      providerPaymentId: confirmed.value.paymentId,
      providerChargeId: confirmed.value.paymentId,
      providerAmountTotalMinor: totalMinor,
      email: "bt-buyer@example.org",
      placedAt: createdAt,
      createdAt,
      updatedAt: createdAt,
    });
    return { orderId, orderNum, paymentId: confirmed.value.paymentId, tx: fakeBraintree.transactions.get(confirmed.value.paymentId)! };
  }

  async function requestRecon(orgId: string, path: string, init: RequestInit & { token?: string; idempotencyKey?: string } = {}) {
    const headers = new Headers(init.headers);
    if (init.token !== undefined) headers.set("authorization", `Bearer ${init.token}`);
    if (init.idempotencyKey !== undefined) headers.set("idempotency-key", init.idempotencyKey);
    if (init.body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");
    const res = await app.request(`/admin/v1/orgs/${orgId}/payments/reconciliation${path}`, { ...init, headers });
    const text = await res.text();
    let json: Record<string, unknown> | undefined;
    try { json = JSON.parse(text) as Record<string, unknown>; } catch {}
    return { status: res.status, text, json, headers: res.headers };
  }

  return {
    adminDb,
    appDb,
    shopA,
    shopB,
    ppRoute,
    ppMerchant,
    btRoute,
    btGateway,
    stripeAccount,
    stripeMerchant,
    ppAccountB,
    ppMerchantB,
    fakePayPal,
    fakeBraintree,
    deps,
    app,
    checkoutApp,
    ownerAKey,
    staffAKey: staffA.key,
    agentAKey: agentA.key,
    readOnlyStaffAKey: readOnlyStaffA.key,
    ownerBKey,
    makePayPalGateway,
    registerGatewayOverride(merchantAccountId: string, gw: PaymentGatewayPort | null) {
      if (gw) registryOverrides.set(merchantAccountId, gw);
      else registryOverrides.delete(merchantAccountId);
    },
    setPayPalMutator(fn?: (url: string, body: { purchase_units: { shipping?: object }[] }) => void) { paypalMutator = fn; },
    placePayPalOrder,
    placeBraintreeOrder,
    requestRecon,
    now,
    advanceClock(ms: number) { clock += ms; },
  };
}

test("PG18: Merchant Admin payment reconciliation API lists unresolved ops, binds Braintree/PayPal candidates, resolves post-capture mismatches, replays idempotently, rejects invalid/unauthorized requests, and enforces tenant RLS", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_api");
  const addr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };

  const cartConfirm = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], "recon-confirm@example.org", addr);
  const htmlConfirm = await (await f.checkoutApp.request(`/checkouts/cn/${cartConfirm.token}?key=${cartConfirm.key}`)).text();
  const sessConfirm = /data-session-id="([^"]+)"/.exec(htmlConfirm)![1];
  const revConfirm = /data-revision="([^"]+)"/.exec(htmlConfirm)![1];
  f.fakePayPal.approve(sessConfirm);
  const tamperedShipping = {
    address: { address_line_1: "999 Changed Rd", admin_area_2: "Montreal", admin_area_1: "QC", postal_code: "H3A 1A1", country_code: "CA" },
  };
  f.setPayPalMutator((_url, body) => {
    f.fakePayPal.orders.get(sessConfirm)!.purchase_units[0].shipping = tamperedShipping;
    body.purchase_units[0].shipping = tamperedShipping;
  });
  assert.equal((await f.checkoutApp.request(`/checkouts/cn/${cartConfirm.token}/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: f.deps.checkoutOrigin },
    body: JSON.stringify({ key: cartConfirm.key, sessionId: sessConfirm, revision: revConfirm, orderID: sessConfirm, email: "recon-confirm@example.org" }),
  })).status, 200);
  f.setPayPalMutator(undefined);
  await pollPayPalOperations(f.appDb, f.makePayPalGateway(), new Date(f.now() + 1_000));
  const [chkConfirm] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.shopA.orgId), eq(checkouts.providerSessionId, sessConfirm)));
  const capConfirmId = f.fakePayPal.orders.get(sessConfirm)!.purchase_units[0].payments!.captures![0].id;

  const cartReverse = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], "recon-reverse@example.org", addr);
  const htmlReverse = await (await f.checkoutApp.request(`/checkouts/cn/${cartReverse.token}?key=${cartReverse.key}`)).text();
  const sessReverse = /data-session-id="([^"]+)"/.exec(htmlReverse)![1];
  const revReverse = /data-revision="([^"]+)"/.exec(htmlReverse)![1];
  f.fakePayPal.approve(sessReverse);
  f.setPayPalMutator((_url, body) => {
    f.fakePayPal.orders.get(sessReverse)!.purchase_units[0].shipping = tamperedShipping;
    body.purchase_units[0].shipping = tamperedShipping;
  });
  assert.equal((await f.checkoutApp.request(`/checkouts/cn/${cartReverse.token}/confirm`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: f.deps.checkoutOrigin },
    body: JSON.stringify({ key: cartReverse.key, sessionId: sessReverse, revision: revReverse, orderID: sessReverse, email: "recon-reverse@example.org" }),
  })).status, 200);
  f.setPayPalMutator(undefined);
  await pollPayPalOperations(f.appDb, f.makePayPalGateway(), new Date(f.now() + 1_000));
  const [chkReverse] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.shopA.orgId), eq(checkouts.providerSessionId, sessReverse)));

  const btOrder = await f.placeBraintreeOrder(2500n);
  const btRefundOpKey = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: btRefundOpKey,
    orderId: btOrder.orderId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    providerPaymentId: btOrder.paymentId,
    status: "pending",
    amountMinor: 700n,
    createdAt: new Date(f.now()),
  });
  f.fakeBraintree.timeoutNext = true;
  assert.equal((await f.btGateway.refund({ key: btRefundOpKey, paymentId: btOrder.paymentId, amount: { currency: "CAD", minor: 700n } }, call)).ok, false);
  const btExtRes = await f.fakeBraintree.transaction.refund(btOrder.paymentId, "7.00");
  assert.equal(btExtRes.success, true);
  const btCandidate = btExtRes.transaction!;
  btCandidate.orderId = btOrder.tx.orderId;
  f.fakeBraintree.settle(btCandidate.id);
  await pollBraintreeTransactions(f.appDb, f.btGateway, f.shopA.orgId, new Date(f.now() + 60_000));

  const ppOrderAmb = await f.placePayPalOrder(3000n);
  const ppAmbOpKey = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: ppAmbOpKey,
    orderId: ppOrderAmb.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrderAmb.paymentId,
    status: "pending",
    amountMinor: 800n,
    createdAt: new Date(f.now()),
  });
  f.fakePayPal.fault("503", /\/refund$/);
  assert.equal((await f.makePayPalGateway().refund({ key: ppAmbOpKey, paymentId: ppOrderAmb.captureId, amount: { currency: "CAD", minor: 800n } }, call)).ok, false);
  const tokRes = await f.fakePayPal.fetch("https://api-m.sandbox.paypal.com/v1/oauth2/token", {
    method: "POST",
    headers: { authorization: "Basic " + Buffer.from("platform:test-only").toString("base64"), "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const ppToken = (await tokRes.json() as { access_token: string }).access_token;
  const ppAssertion = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") + "."
    + Buffer.from(JSON.stringify({ iss: "platform", payer_id: "PP_RECON_SELLER" })).toString("base64url") + ".";
  const ppExtRes = await f.fakePayPal.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${ppOrderAmb.captureId}/refund`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ppToken}`,
      "paypal-auth-assertion": ppAssertion,
      "paypal-request-id": "pp-ext-cand-" + randomUUID(),
      "content-type": "application/json",
    },
    body: JSON.stringify({ amount: { currency_code: "CAD", value: "8.00" } }),
  });
  assert.equal(ppExtRes.status, 201);
  const ppCandidate = await ppExtRes.json() as { id: string };
  await pollPayPalOperations(f.appDb, f.makePayPalGateway(), new Date(f.now() + 1_000));

  const ppOrderPending = await f.placePayPalOrder(2500n);
  f.fakePayPal.nextRefundStatus = "PENDING";
  const ppPendingKey = randomUUID();
  const ppPendingRes = await f.makePayPalGateway().refund({ key: ppPendingKey, paymentId: ppOrderPending.captureId, amount: { currency: "CAD", minor: 500n } }, call);
  assert.ok(ppPendingRes.ok);

  const stripeOpKey = "st-unknown-" + randomUUID();
  const stripeDigest = digest(["stripe", stripeOpKey]);
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "stripe",
    providerAccountId: f.stripeAccount.id,
    merchantAccountId: f.stripeMerchant.id,
    operationKey: stripeOpKey,
    operation: "refund",
    requestDigest: stripeDigest,
    state: "unknown",
    nextDueAt: new Date(f.now() + 60_000),
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });

  const shopBOpKey = "pp-shop-b-" + randomUUID();
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopB.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.ppAccountB.id,
    merchantAccountId: f.ppMerchantB.id,
    operationKey: shopBOpKey,
    operation: "confirm",
    requestDigest: digest(["shopB", shopBOpKey]),
    state: "unknown",
    remoteId: "C_SHOP_B_001",
    lastErrorCode: PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const shopBEncodedOpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppAccountB.id,
    merchantAccountId: f.ppMerchantB.id,
    operationKey: shopBOpKey,
  });

  const listRes = await f.requestRecon(f.shopA.orgId, "", { method: "GET", token: f.ownerAKey });
  assert.equal(listRes.status, 200, listRes.text);
  const listed = listRes.json as unknown as ReconciliationListResponse;
  assert.equal(listed.counts.total, 6);
  assert.equal(listed.counts.needsManualResolution, 4);
  assert.equal(listed.counts.reconciling, 1);
  assert.equal(listed.counts.unknown, 1);
  assert.ok(!listed.items.some(i => i.providerOperationId === "C_SHOP_B_001"), "Shop A must NEVER see Shop B operations");

  const confirmItem = listed.items.find(i => i.checkoutId === chkConfirm.id)!;
  assert.ok(confirmItem);
  assert.equal(confirmItem.provider, "paypal");
  assert.equal(confirmItem.kind, "confirm");
  assert.equal(confirmItem.state, "needs_manual_resolution");
  assert.equal(confirmItem.reason, PAYPAL_POST_CAPTURE_MISMATCH_ERROR);
  assert.equal(confirmItem.providerOperationId, capConfirmId);

  const reverseItem = listed.items.find(i => i.checkoutId === chkReverse.id)!;
  assert.ok(reverseItem);

  const btItem = listed.items.find(i => i.provider === "braintree" && i.kind === "refund")!;
  assert.ok(btItem);
  assert.equal(btItem.state, "needs_manual_resolution");
  assert.equal(btItem.orderId, btOrder.orderId);
  assert.equal(btItem.orderNumber, btOrder.orderNum);
  assert.equal(btItem.amountMinor, "700");
  assert.equal(btItem.currency, "CAD");
  assert.deepEqual(btItem.candidates.map(c => c.id), [btCandidate.id]);

  const ppAmbItem = listed.items.find(i => i.provider === "paypal" && i.kind === "refund" && i.state === "needs_manual_resolution")!;
  assert.ok(ppAmbItem);
  assert.equal(ppAmbItem.reason, PAYPAL_AMBIGUOUS_REFUND_ERROR);
  assert.deepEqual(ppAmbItem.candidates.map(c => c.id), [ppCandidate.id]);

  const stripeItem = listed.items.find(i => i.provider === "stripe")!;
  assert.ok(stripeItem);
  assert.equal(stripeItem.state, "unknown");

  const directB = await withOrg(f.shopB.orgId, () => listPaymentReconciliationItems(f.appDb, f.shopB.orgId));
  assert.equal(directB.counts.total, 1);
  assert.equal(directB.items[0].operationId, shopBEncodedOpId);

  const onlyBt = await f.requestRecon(f.shopA.orgId, "?provider=braintree", { method: "GET", token: f.ownerAKey });
  assert.equal(onlyBt.status, 200);
  assert.equal((onlyBt.json as unknown as ReconciliationListResponse).counts.total, 1);
  assert.equal((await f.requestRecon(f.shopA.orgId, "?provider=bogus", { method: "GET", token: f.ownerAKey })).status, 400);

  assert.equal((await f.requestRecon(f.shopA.orgId, "", { method: "GET" })).status, 401);
  assert.equal((await f.requestRecon(f.shopB.orgId, "", { method: "GET", token: f.ownerAKey })).status, 401);
  assert.equal((await f.requestRecon(f.shopA.orgId, "", { method: "GET", token: f.readOnlyStaffAKey })).status, 403);

  const agentAttempt = await f.requestRecon(f.shopA.orgId, `/${btItem.operationId}/resolve`, {
    method: "POST",
    token: f.agentAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "bind_candidate", providerReferenceId: btCandidate.id, reason: "Agent try" }),
  });
  assert.equal(agentAttempt.status, 403, agentAttempt.text);

  const roAttempt = await f.requestRecon(f.shopA.orgId, `/${btItem.operationId}/resolve`, {
    method: "POST",
    token: f.readOnlyStaffAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "bind_candidate", providerReferenceId: btCandidate.id, reason: "RO try" }),
  });
  assert.equal(roAttempt.status, 403, roAttempt.text);

  assert.equal((await f.requestRecon(f.shopA.orgId, `/${btItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    body: JSON.stringify({ resolution: "bind_candidate", providerReferenceId: btCandidate.id, reason: "No key" }),
  })).status, 400);

  assert.equal((await f.requestRecon(f.shopA.orgId, `/${btItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "bind_candidate", providerReferenceId: btCandidate.id, reason: "   " }),
  })).status, 400);

  assert.equal((await f.requestRecon(f.shopA.orgId, `/${btItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "ignore_it", reason: "Bad enum" }),
  })).status, 400);

  assert.equal((await f.requestRecon(f.shopA.orgId, `/${btItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "bind_candidate", reason: "Missing ref" }),
  })).status, 400);

  assert.equal((await f.requestRecon(f.shopA.orgId, `/${btItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "bind_candidate", providerReferenceId: "bt_nonexistent", reason: "Wrong ref" }),
  })).status, 409);

  assert.equal((await f.requestRecon(f.shopA.orgId, `/${confirmItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Should not orphan captured payment" }),
  })).status, 409);

  const crossTenantResolve = await f.requestRecon(f.shopA.orgId, `/${shopBEncodedOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", providerReferenceId: "C_SHOP_B_001", reason: "Cross tenant attack" }),
  });
  assert.equal(crossTenantResolve.status, 404, crossTenantResolve.text);
  assert.equal((await withOrg(f.shopB.orgId, () => listPaymentReconciliationItems(f.appDb, f.shopB.orgId))).counts.total, 1);

  const btResolveKey = randomUUID();
  const btResolved = await f.requestRecon(f.shopA.orgId, `/${btItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: btResolveKey,
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: btCandidate.id,
      reason: "Verified Braintree refund ID in Control Panel",
    }),
  });
  assert.equal(btResolved.status, 200, btResolved.text);
  assert.equal(btResolved.json?.ok, true);
  assert.equal(btResolved.json?.operationId, btItem.operationId);
  assert.equal(btResolved.json?.provider, "braintree");
  assert.equal(btResolved.json?.resolution, "bind_candidate");
  assert.equal(btResolved.json?.state, "confirmed");
  assert.equal(btResolved.json?.resolutionStatus, "resolved");
  assert.equal(btResolved.json?.resolved, true);
  assert.equal(btResolved.json?.providerStatus, "succeeded");
  assert.equal(btResolved.json?.nextDueAt, null);
  assert.equal(btResolved.json?.providerReferenceId, btCandidate.id);
  assert.ok(typeof btResolved.json?.resolvedBy === "string" && btResolved.json.resolvedBy.length > 0);
  assert.ok(typeof btResolved.json?.resolvedAt === "string");

  const btGovReqId = btResolved.headers.get("x-governance-request")!;
  assert.ok(btGovReqId);
  const [btAuditSnap] = await f.adminDb.select().from(paymentSnapshots).where(and(
    eq(paymentSnapshots.orgId, f.shopA.orgId),
    eq(paymentSnapshots.id, reconciliationAuditSnapshotId(btGovReqId, btItem.operationId)),
  ));
  assert.ok(btAuditSnap, "resolution must persist immutable audit metadata in cm__payment_snapshots");

  const [btOrderAfter] = await f.adminDb.select().from(orders).where(eq(orders.id, btOrder.orderId));
  assert.equal(btOrderAfter.refundedMinor, 700n);
  assert.equal(btOrderAfter.financialStatus, "partially_refunded");

  const btReplay = await f.requestRecon(f.shopA.orgId, `/${btItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: btResolveKey,
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: btCandidate.id,
      reason: "Verified Braintree refund ID in Control Panel",
    }),
  });
  assert.equal(btReplay.status, 200, btReplay.text);
  assert.deepEqual(btReplay.json, btResolved.json);

  const btKeyConflict = await f.requestRecon(f.shopA.orgId, `/${btItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: btResolveKey,
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: btCandidate.id,
      reason: "Different reason under reused key",
    }),
  });
  assert.equal(btKeyConflict.status, 409, btKeyConflict.text);

  // Level 1 governance: staff request queues an approval (202), and owner approval executes it (200).
  const ppBindRes = await f.requestRecon(f.shopA.orgId, `/${ppAmbItem.operationId}/resolve`, {
    method: "POST",
    token: f.staffAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: ppCandidate.id,
      reason: "Verified PayPal refund ID in Activity",
    }),
  });
  assert.equal(ppBindRes.status, 202, ppBindRes.text);
  const approvalId = (ppBindRes.json?.approval as { id?: string } | undefined)?.id ?? ppBindRes.headers.get("x-governance-request")!;
  assert.ok(approvalId);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, ppOrderAmb.orderId)))[0].refundedMinor, 0n);

  const approveRes = await f.app.request(`/admin/v1/orgs/${f.shopA.orgId}/approvals/${approvalId}/approve`, {
    method: "POST",
    headers: { authorization: `Bearer ${f.ownerAKey}`, "content-type": "application/json" },
    body: JSON.stringify({ note: "Approved PayPal candidate bind" }),
  });
  assert.equal(approveRes.status, 200, await approveRes.clone().text());
  const approveJson = await approveRes.json() as { result?: { status: number; body: Record<string, unknown> } };
  assert.equal(approveJson.result?.status, 200);
  assert.equal(approveJson.result?.body.ok, true);
  assert.equal(approveJson.result?.body.provider, "paypal");
  assert.equal(approveJson.result?.body.providerReferenceId, ppCandidate.id);
  const [ppOrderAmbAfter] = await f.adminDb.select().from(orders).where(eq(orders.id, ppOrderAmb.orderId));
  assert.equal(ppOrderAmbAfter.refundedMinor, 800n);

  const ppConfirmRes = await f.requestRecon(f.shopA.orgId, `/${confirmItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "confirm",
      reason: "Customer confirmed updated shipping address by phone",
    }),
  });
  assert.equal(ppConfirmRes.status, 200, ppConfirmRes.text);
  assert.equal(ppConfirmRes.json?.ok, true);
  assert.equal(ppConfirmRes.json?.state, "confirmed");
  assert.equal(ppConfirmRes.json?.providerReferenceId, capConfirmId);
  const confirmedOrders = await f.adminDb.select().from(orders).where(and(eq(orders.orgId, f.shopA.orgId), eq(orders.checkoutId, chkConfirm.id)));
  assert.equal(confirmedOrders.length, 1);
  assert.equal(confirmedOrders[0].financialStatus, "paid");

  const refundsBeforeReverse = f.fakePayPal.refunds.size;
  const ppReverseRes = await f.requestRecon(f.shopA.orgId, `/${reverseItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "refund_or_void",
      reason: "Address changed to unsupported destination; refunding capture",
    }),
  });
  assert.equal(ppReverseRes.status, 200, ppReverseRes.text);
  assert.equal(ppReverseRes.json?.ok, true);
  assert.equal(ppReverseRes.json?.state, "refused");
  assert.equal(ppReverseRes.json?.resolutionStatus, "resolved");
  assert.equal(ppReverseRes.json?.resolved, true);
  assert.equal(ppReverseRes.json?.nextDueAt, null);
  assert.equal(f.fakePayPal.refunds.size, refundsBeforeReverse + 1);
  const [chkReverseAfter] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.shopA.orgId), eq(checkouts.id, chkReverse.id)));
  assert.equal(chkReverseAfter.status, "expired");
  const [resReverseAfter] = await f.adminDb.select().from(inventoryReservations).where(and(eq(inventoryReservations.orgId, f.shopA.orgId), eq(inventoryReservations.checkoutId, chkReverse.id)));
  assert.equal(resReverseAfter.status, "released");

  // P0-2: mark_failed without gateway returns 503; with empty provider lookup returns 409; requires positive terminal failure evidence.
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${stripeItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "No Stripe gateway registered" }),
  })).status, 503);

  let stripeLookupResult: { ok: true; value: { id: string; paymentId: string; amount: { currency: string; minor: bigint }; status: "failed" } | null } = { ok: true, value: null };
  f.registerGatewayOverride(f.stripeMerchant.id, {
    route: {
      orgId: f.shopA.orgId,
      paymentProvider: "stripe" as const,
      accountId: f.stripeAccount.id,
      merchantAccountId: f.stripeMerchant.id,
      live: false,
    },
    async findOperation() {
      return stripeLookupResult;
    },
  } as unknown as PaymentGatewayPort);

  assert.equal((await f.requestRecon(f.shopA.orgId, `/${stripeItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Empty lookup must not mark failed" }),
  })).status, 409);

  stripeLookupResult = {
    ok: true,
    value: { id: "re_failed_verified_1", paymentId: "pi_test_1", amount: { currency: "CAD", minor: 500n }, status: "failed" },
  };
  const stripeFailRes = await f.requestRecon(f.shopA.orgId, `/${stripeItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "mark_failed",
      reason: "Confirmed in Stripe that refund status is failed",
    }),
  });
  f.registerGatewayOverride(f.stripeMerchant.id, null);
  assert.equal(stripeFailRes.status, 200, stripeFailRes.text);
  assert.equal(stripeFailRes.json?.state, "refused");
  assert.equal(stripeFailRes.json?.resolutionStatus, "resolved");
  assert.equal(stripeFailRes.json?.resolved, true);
  assert.equal(stripeFailRes.json?.providerStatus, "failed");
  assert.equal(stripeFailRes.json?.nextDueAt, null);

  const afterList = (await f.requestRecon(f.shopA.orgId, "", { method: "GET", token: f.ownerAKey })).json as unknown as ReconciliationListResponse;
  assert.equal(afterList.counts.total, 1);
  assert.equal(afterList.counts.reconciling, 1);
  assert.equal(afterList.counts.needsManualResolution, 0);
  assert.equal(afterList.counts.unknown, 0);
  const remaining: ReconciliationItem = afterList.items[0];
  assert.equal(remaining.provider, "paypal");
  assert.equal(remaining.kind, "refund");
});

test("PG18: HIGH #4 & #5 refund_or_void handles failed/pending refunds safely, blocks terminal ops, protects funded remoteIds from mark_failed, refuses generic confirm on refunds, and inherits adminRoutes auth structurally", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_hardening");
  const addr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };
  const tamperedShipping = {
    address: { address_line_1: "999 Changed Rd", admin_area_2: "Montreal", admin_area_1: "QC", postal_code: "H3A 1A1", country_code: "CA" },
  };

  async function createParkedMismatchCheckout(email: string) {
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], email, addr);
    const html = await (await f.checkoutApp.request(`/checkouts/cn/${cart.token}?key=${cart.key}`)).text();
    const sess = /data-session-id="([^"]+)"/.exec(html)![1];
    const rev = /data-revision="([^"]+)"/.exec(html)![1];
    f.fakePayPal.approve(sess);
    f.setPayPalMutator((_url, body) => {
      f.fakePayPal.orders.get(sess)!.purchase_units[0].shipping = tamperedShipping;
      body.purchase_units[0].shipping = tamperedShipping;
    });
    assert.equal((await f.checkoutApp.request(`/checkouts/cn/${cart.token}/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: f.deps.checkoutOrigin },
      body: JSON.stringify({ key: cart.key, sessionId: sess, revision: rev, orderID: sess, email }),
    })).status, 200);
    f.setPayPalMutator(undefined);
    await pollPayPalOperations(f.appDb, f.makePayPalGateway(), new Date(f.now() + 1_000));
    const [chk] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.shopA.orgId), eq(checkouts.providerSessionId, sess)));
    const capId = f.fakePayPal.orders.get(sess)!.purchase_units[0].payments!.captures![0].id;
    const opKey = `paypal_confirm_${chk.id}`;
    const opId = encodeOperationId({
      kind: "op",
      provider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: opKey,
    });
    return { chk, capId, opKey, opId };
  }

  // 1. HIGH #4: refund_or_void with provider refund status === "failed" -> 409, checkout stays open/reserved, op stays unresolved!
  const failedCase = await createParkedMismatchCheckout("recon-refund-failed@example.org");
  f.fakePayPal.nextRefundStatus = "FAILED";
  const failedRev = await f.requestRecon(f.shopA.orgId, `/${failedCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Refund mismatched capture (provider returns FAILED)" }),
  });
  assert.equal(failedRev.status, 409, failedRev.text);
  const [chkAfterFail] = await f.adminDb.select().from(checkouts).where(eq(checkouts.id, failedCase.chk.id));
  assert.equal(chkAfterFail.status, "open", "checkout must NOT be released when provider refund fails");
  const [resAfterFail] = await f.adminDb.select().from(inventoryReservations).where(eq(inventoryReservations.checkoutId, failedCase.chk.id));
  assert.equal(resAfterFail.status, "active", "inventory reservation must stay active when provider refund fails");
  const [opAfterFail] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, failedCase.opKey)));
  assert.equal(opAfterFail.state, "unknown");
  assert.equal(opAfterFail.lastErrorCode, PAYPAL_POST_CAPTURE_MISMATCH_ERROR);

  // 2. HIGH #4: refund_or_void with provider refund status === "pending" -> stays reconciling, checkout stays reserved, failure surfaces on poll!
  const pendingFailCase = await createParkedMismatchCheckout("recon-refund-pending-fail@example.org");
  f.fakePayPal.nextRefundStatus = "PENDING";
  const pendingRev = await f.requestRecon(f.shopA.orgId, `/${pendingFailCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Refund mismatched capture (provider returns PENDING)" }),
  });
  assert.equal(pendingRev.status, 200, pendingRev.text);
  assert.equal(pendingRev.json?.state, "reconciling");
  const pendingRefundId = String(pendingRev.json?.providerReferenceId ?? "");
  assert.ok(pendingRefundId);

  const [chkWhilePending] = await f.adminDb.select().from(checkouts).where(eq(checkouts.id, pendingFailCase.chk.id));
  assert.equal(chkWhilePending.status, "open", "checkout must NOT be released while reversal refund is pending");
  const [resWhilePending] = await f.adminDb.select().from(inventoryReservations).where(eq(inventoryReservations.checkoutId, pendingFailCase.chk.id));
  assert.equal(resWhilePending.status, "active");
  const [opWhilePending] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, pendingFailCase.opKey)));
  assert.equal(opWhilePending.state, "unknown");
  assert.equal(opWhilePending.lastErrorCode, RECONCILED_REFUND_PENDING_ERROR);
  assert.ok(opWhilePending.nextDueAt);

  const pendingReqId = pendingRev.headers.get("x-governance-request")!;
  const [pendingAudit] = await f.adminDb.select().from(paymentSnapshots).where(and(
    eq(paymentSnapshots.orgId, f.shopA.orgId),
    eq(paymentSnapshots.id, reconciliationAuditSnapshotId(pendingReqId, pendingFailCase.opId)),
  ));
  assert.equal((pendingAudit?.money as Record<string, unknown>)?.reversalCode, RECONCILED_REFUND_PENDING_ERROR);
  assert.equal((pendingAudit?.money as Record<string, unknown>)?.alertOnFailure, true);

  // Subsequent refund failure at PayPal surfaces to operator via polling!
  f.fakePayPal.setRefundStatus(pendingRefundId, "FAILED");
  await pollPayPalOperations(f.appDb, f.makePayPalGateway(), new Date(Date.now() + 5_000));
  const [opAfterPendingFail] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, pendingFailCase.opKey)));
  assert.equal(opAfterPendingFail.state, "unknown");
  assert.equal(opAfterPendingFail.lastErrorCode, RECONCILED_REFUND_FAILED_ERROR);
  assert.equal(opAfterPendingFail.nextDueAt, null);
  const listAfterPendingFail = (await f.requestRecon(f.shopA.orgId, "", { method: "GET", token: f.ownerAKey })).json as unknown as ReconciliationListResponse;
  const surfaced = listAfterPendingFail.items.find(i => i.operationId === pendingFailCase.opId);
  assert.equal(surfaced?.state, "needs_manual_resolution");
  assert.equal(surfaced?.reason, RECONCILED_REFUND_FAILED_ERROR);

  // Pending reversal that later succeeds releases checkout and marks reconciled_refunded.
  const pendingOkCase = await createParkedMismatchCheckout("recon-refund-pending-ok@example.org");
  f.fakePayPal.nextRefundStatus = "PENDING";
  const pendingOkRev = await f.requestRecon(f.shopA.orgId, `/${pendingOkCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Pending reversal that completes" }),
  });
  assert.equal(pendingOkRev.status, 200, pendingOkRev.text);
  assert.equal(pendingOkRev.json?.state, "reconciling");
  f.fakePayPal.setRefundStatus(String(pendingOkRev.json?.providerReferenceId), "COMPLETED");
  await pollPayPalOperations(f.appDb, f.makePayPalGateway(), new Date(Date.now() + 5_000));
  const [opStillFailedAfterSecondPoll] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, pendingFailCase.opKey)));
  assert.equal(opStillFailedAfterSecondPoll.lastErrorCode, RECONCILED_REFUND_FAILED_ERROR, "reconciled_refund_failed must stay parked across subsequent polls");
  const [opAfterPendingOk] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, pendingOkCase.opKey)));
  assert.equal(opAfterPendingOk.state, "refused");
  assert.equal(opAfterPendingOk.lastErrorCode, "reconciled_refunded");
  const [chkAfterPendingOk] = await f.adminDb.select().from(checkouts).where(eq(checkouts.id, pendingOkCase.chk.id));
  assert.equal(chkAfterPendingOk.status, "expired");

  // 3. HIGH #5: Terminal operations (refused, or confirmed && nextDueAt === null) MUST return 409 across ALL resolution branches!
  for (const resolution of ["confirm", "refund_or_void", "bind_candidate", "mark_failed"] as const) {
    const resRefused = await f.requestRecon(f.shopA.orgId, `/${pendingOkCase.opId}/resolve`, {
      method: "POST",
      token: f.ownerAKey,
      idempotencyKey: randomUUID(),
      body: JSON.stringify({
        resolution,
        ...(resolution === "bind_candidate" ? { providerReferenceId: "ref_1" } : {}),
        reason: `Terminal refused check for ${resolution}`,
      }),
    });
    assert.equal(resRefused.status, 409, `refused op must reject ${resolution} with 409: ${resRefused.text}`);
  }

  const confirmedSettledKey = "pp-confirmed-settled-" + randomUUID();
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: confirmedSettledKey,
    operation: "confirm",
    requestDigest: digest(["settled", confirmedSettledKey]),
    state: "confirmed",
    remoteId: pendingOkCase.capId,
    nextDueAt: null,
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const confirmedSettledId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: confirmedSettledKey,
  });
  for (const resolution of ["confirm", "refund_or_void", "bind_candidate", "mark_failed"] as const) {
    const resSettled = await f.requestRecon(f.shopA.orgId, `/${confirmedSettledId}/resolve`, {
      method: "POST",
      token: f.ownerAKey,
      idempotencyKey: randomUUID(),
      body: JSON.stringify({
        resolution,
        ...(resolution === "bind_candidate" ? { providerReferenceId: "ref_1" } : {}),
        reason: `Terminal confirmed check for ${resolution}`,
      }),
    });
    assert.equal(resSettled.status, 409, `settled confirmed op must reject ${resolution} with 409: ${resSettled.text}`);
  }

  // 4. HIGH #5: mark_failed MUST reject ANY confirm/capture/authorize op with a funded remoteId (even with no mismatch error code)!
  const fundedOrder = await f.placePayPalOrder(1800n);
  for (const opKind of ["confirm", "capture", "authorize"] as const) {
    const fundedKey = `pp-funded-${opKind}-${randomUUID()}`;
    await f.adminDb.insert(providerOperations).values({
      orgId: f.shopA.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: fundedKey,
      operation: opKind,
      requestDigest: digest(["funded", fundedKey]),
      state: "unknown",
      remoteId: fundedOrder.captureId,
      lastErrorCode: null,
      createdAt: new Date(f.now()),
      updatedAt: new Date(f.now()),
    });
    const fundedOpId = encodeOperationId({
      kind: "op",
      provider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: fundedKey,
    });
    const resMarkFailed = await f.requestRecon(f.shopA.orgId, `/${fundedOpId}/resolve`, {
      method: "POST",
      token: f.ownerAKey,
      idempotencyKey: randomUUID(),
      body: JSON.stringify({ resolution: "mark_failed", reason: `Attempt to mark funded ${opKind} failed` }),
    });
    assert.equal(resMarkFailed.status, 409, `mark_failed on funded ${opKind} must return 409: ${resMarkFailed.text}`);
  }

  // Once provider reports the capture is declined, mark_failed succeeds.
  f.fakePayPal.setCaptureStatus(fundedOrder.captureId, "DECLINED");
  const declinedKey = "pp-declined-confirm-" + randomUUID();
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: declinedKey,
    operation: "confirm",
    requestDigest: digest(["declined", declinedKey]),
    state: "unknown",
    remoteId: fundedOrder.captureId,
    lastErrorCode: null,
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const declinedOpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: declinedKey,
  });
  const declinedMarkRes = await f.requestRecon(f.shopA.orgId, `/${declinedOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Verified capture declined at PayPal" }),
  });
  assert.equal(declinedMarkRes.status, 200, declinedMarkRes.text);
  assert.equal(declinedMarkRes.json?.state, "refused");

  // 5. HIGH #5: Generic confirm MUST be refused (409) on Braintree and Stripe refund operations!
  const btRefundKey = "bt-generic-confirm-" + randomUUID();
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: btRefundKey,
    operation: "refund",
    requestDigest: digest(["bt-ref", btRefundKey]),
    state: "unknown",
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const btRefundOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: btRefundKey,
  });
  const btGenericConfirm = await f.requestRecon(f.shopA.orgId, `/${btRefundOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", providerReferenceId: "bt_fake_ref", reason: "Unsafe generic confirm" }),
  });
  assert.equal(btGenericConfirm.status, 409, btGenericConfirm.text);

  const stripeRefundKey = "st-generic-confirm-" + randomUUID();
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "stripe",
    providerAccountId: f.stripeAccount.id,
    merchantAccountId: f.stripeMerchant.id,
    operationKey: stripeRefundKey,
    operation: "refund",
    requestDigest: digest(["st-ref", stripeRefundKey]),
    state: "unknown",
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const stripeRefundOpId = encodeOperationId({
    kind: "op",
    provider: "stripe",
    providerAccountId: f.stripeAccount.id,
    merchantAccountId: f.stripeMerchant.id,
    operationKey: stripeRefundKey,
  });
  const stripeGenericConfirm = await f.requestRecon(f.shopA.orgId, `/${stripeRefundOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", providerReferenceId: "re_fake_123", reason: "Unsafe generic confirm" }),
  });
  assert.equal(stripeGenericConfirm.status, 409, stripeGenericConfirm.text);

  // 6. HIGH #5: Mounted structurally inside adminRoutes (direct adminRoutes instance enforces auth without server.ts)
  const standaloneAdmin = adminRoutes(f.appDb, {});
  const unauthDirect = await standaloneAdmin.request(`/admin/v1/orgs/${f.shopA.orgId}/payments/reconciliation`);
  assert.equal(unauthDirect.status, 401);
  const authDirect = await standaloneAdmin.request(`/admin/v1/orgs/${f.shopA.orgId}/payments/reconciliation`, {
    headers: { authorization: `Bearer ${f.ownerAKey}` },
  });
  assert.equal(authDirect.status, 200);
});

test("PG18: P1-2 pending external refund confirm and mark_failed enforce live provider verification for both PayPal and Braintree", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_ext_refund");

  // 1. PayPal pending external refund (rf_...): reject unverified mark_failed/confirm while PENDING, settled, or unreachable.
  const ppOrder = await f.placePayPalOrder(2500n);
  f.fakePayPal.nextRefundStatus = "PENDING";
  const tokRes = await f.fakePayPal.fetch("https://api-m.sandbox.paypal.com/v1/oauth2/token", {
    method: "POST",
    headers: { authorization: "Basic " + Buffer.from("platform:test-only").toString("base64"), "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const ppToken = (await tokRes.json() as { access_token: string }).access_token;
  const ppAssertion = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") + "."
    + Buffer.from(JSON.stringify({ iss: "platform", payer_id: "PP_RECON_SELLER" })).toString("base64url") + ".";
  const createExtPayPalRefund = async (value: string) => {
    const res = await f.fakePayPal.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${ppOrder.captureId}/refund`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ppToken}`,
        "paypal-auth-assertion": ppAssertion,
        "paypal-request-id": "pp-ext-ref-" + randomUUID(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ amount: { currency_code: "CAD", value } }),
    });
    assert.equal(res.status, 201);
    return (await res.json() as { id: string }).id;
  };
  const ppPendingRefId = await createExtPayPalRefund("6.00");
  const ppRefundRowId = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: ppRefundRowId,
    orderId: ppOrder.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrder.paymentId,
    providerRefundId: ppPendingRefId,
    status: "pending",
    amountMinor: 600n,
    createdAt: new Date(f.now()),
  });
  const ppRfOpId = encodeOperationId({ kind: "refund", refundId: ppRefundRowId });

  assert.equal((await f.requestRecon(f.shopA.orgId, `/${ppRfOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Try failing while PayPal PENDING" }),
  })).status, 409);
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${ppRfOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Try confirming while PayPal PENDING" }),
  })).status, 409);

  f.fakePayPal.setRefundStatus(ppPendingRefId, "COMPLETED");
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${ppRfOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Try failing while PayPal COMPLETED" }),
  })).status, 409);

  f.fakePayPal.fault("503", new RegExp(`/v2/payments/refunds/${ppPendingRefId}$`));
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${ppRfOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Try failing while PayPal 503" }),
  })).status, 502);

  const ppConfirmOk = await f.requestRecon(f.shopA.orgId, `/${ppRfOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "PayPal refund settled" }),
  });
  assert.equal(ppConfirmOk.status, 200, ppConfirmOk.text);
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, ppRefundRowId)))[0].status, "succeeded");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, ppOrder.orderId)))[0].refundedMinor, 600n);

  f.fakePayPal.nextRefundStatus = "FAILED";
  const ppFailedRefId = await createExtPayPalRefund("4.00");
  const ppFailedRowId = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: ppFailedRowId,
    orderId: ppOrder.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrder.paymentId,
    providerRefundId: ppFailedRefId,
    status: "pending",
    amountMinor: 400n,
    createdAt: new Date(f.now()),
  });
  const ppFailRfOpId = encodeOperationId({ kind: "refund", refundId: ppFailedRowId });
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${ppFailRfOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Cannot confirm FAILED PayPal refund" }),
  })).status, 409);
  const ppMarkFailedOk = await f.requestRecon(f.shopA.orgId, `/${ppFailRfOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "PayPal confirmed FAILED" }),
  });
  assert.equal(ppMarkFailedOk.status, 200, ppMarkFailedOk.text);
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, ppFailedRowId)))[0].status, "failed");

  // 2. Braintree pending external refund (rf_...): live verification for both confirm and mark_failed.
  const btOrder = await f.placeBraintreeOrder(2500n);
  const btCreditRes = await f.fakeBraintree.transaction.refund(btOrder.paymentId, "5.00");
  assert.equal(btCreditRes.success, true);
  const btCredit = btCreditRes.transaction!;
  const btRfRowId = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: btRfRowId,
    orderId: btOrder.orderId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    providerPaymentId: btOrder.paymentId,
    providerRefundId: btCredit.id,
    status: "pending",
    amountMinor: 500n,
    createdAt: new Date(f.now()),
  });
  const btRfOpId = encodeOperationId({ kind: "refund", refundId: btRfRowId });

  // While submitted_for_settlement (pending), both confirm and mark_failed MUST fail with 409.
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${btRfOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Cannot confirm unsettled Braintree refund" }),
  })).status, 409);
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${btRfOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Cannot fail pending Braintree refund" }),
  })).status, 409);

  // When Braintree is unreachable, both return 502.
  f.fakeBraintree.timeoutNext = true;
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${btRfOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Braintree timeout" }),
  })).status, 502);

  // Wrong amount mismatch rejects confirm.
  const btWrongAmtRes = await f.fakeBraintree.transaction.refund(btOrder.paymentId, "3.00");
  assert.equal(btWrongAmtRes.success, true);
  f.fakeBraintree.settle(btWrongAmtRes.transaction!.id);
  const btMismatchRowId = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: btMismatchRowId,
    orderId: btOrder.orderId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    providerPaymentId: btOrder.paymentId,
    providerRefundId: btWrongAmtRes.transaction!.id,
    status: "pending",
    amountMinor: 900n,
    createdAt: new Date(f.now()),
  });
  const btMismatchOpId = encodeOperationId({ kind: "refund", refundId: btMismatchRowId });
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${btMismatchOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Wrong amount" }),
  })).status, 409);

  // Once settled in Braintree, mark_failed is refused (409) and confirm succeeds (200).
  f.fakeBraintree.settle(btCredit.id);
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${btRfOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Cannot fail settled Braintree refund" }),
  })).status, 409);
  const btConfirmOk = await f.requestRecon(f.shopA.orgId, `/${btRfOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Braintree refund settled" }),
  });
  assert.equal(btConfirmOk.status, 200, btConfirmOk.text);
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, btRfRowId)))[0].status, "succeeded");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, btOrder.orderId)))[0].refundedMinor, 500n);

  // Once settlement_declined in Braintree, confirm is refused (409) and mark_failed succeeds (200).
  const btDeclinedCredit = (await f.fakeBraintree.transaction.refund(btOrder.paymentId, "2.00")).transaction!;
  f.fakeBraintree.transactions.get(btDeclinedCredit.id)!.status = "settlement_declined";
  const btDecRowId = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: btDecRowId,
    orderId: btOrder.orderId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    providerPaymentId: btOrder.paymentId,
    providerRefundId: btDeclinedCredit.id,
    status: "pending",
    amountMinor: 200n,
    createdAt: new Date(f.now()),
  });
  const btDecOpId = encodeOperationId({ kind: "refund", refundId: btDecRowId });
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${btDecOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Cannot confirm declined Braintree refund" }),
  })).status, 409);
  const btDecFailOk = await f.requestRecon(f.shopA.orgId, `/${btDecOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Braintree confirmed settlement_declined" }),
  });
  assert.equal(btDecFailOk.status, 200, btDecFailOk.text);
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, btDecRowId)))[0].status, "failed");
});

test("PG18: P0-4 & P1-2 unsettled confirmed confirm ops surface in queue, generic non-refund confirm verifies provider and settles checkout or keeps nextDueAt armed", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_unsettled");
  const addr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };

  // 1. Confirmed PayPal confirm op interrupted before local order creation (order_id IS NULL).
  const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], "unsettled-pp@example.org", addr);
  const html = await (await f.checkoutApp.request(`/checkouts/cn/${cart.token}?key=${cart.key}`)).text();
  const sessId = /data-session-id="([^"]+)"/.exec(html)![1];
  const [chk] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.shopA.orgId), eq(checkouts.providerSessionId, sessId)));
  f.fakePayPal.approve(sessId);
  const confirmedPay = await f.makePayPalGateway().confirm({
    key: `paypal_confirm_${chk.id}`,
    sessionId: sessId,
    token: sessId,
  }, call);
  assert.ok(confirmedPay.ok && confirmedPay.value.paymentId);
  // Simulate crash right after provider confirm committed (ops.state='confirmed', nextDueAt=null, checkout still 'open', NO order!).
  const [opBefore] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operationKey, `paypal_confirm_${chk.id}`),
  ));
  assert.equal(opBefore.state, "confirmed");
  assert.notEqual(opBefore.nextDueAt, null, "confirmed PayPal confirm op keeps nextDueAt armed until local checkout settlement commits");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.checkoutId, chk.id))).length, 0);

  const listedBefore = (await f.requestRecon(f.shopA.orgId, "", { method: "GET", token: f.ownerAKey })).json as unknown as ReconciliationListResponse;
  assert.equal(listedBefore.counts.unsettledConfirmed, 1);
  const unsettledItem = listedBefore.items.find(i => i.checkoutId === chk.id);
  assert.ok(unsettledItem, "confirmed confirm op with unsettled checkout MUST surface in queue");
  assert.equal(unsettledItem.state, "reconciling");
  assert.equal(unsettledItem.reason, CONFIRMED_CHECKOUT_UNSETTLED_REASON);
  assert.equal(unsettledItem.orderId, null);

  // Operator confirms -> verifies PayPal live, settles local checkout into an order, clears queue item.
  const settledRes = await f.requestRecon(f.shopA.orgId, `/${unsettledItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Recover interrupted PayPal order settlement" }),
  });
  assert.equal(settledRes.status, 200, settledRes.text);
  const createdOrders = await f.adminDb.select().from(orders).where(eq(orders.checkoutId, chk.id));
  assert.equal(createdOrders.length, 1);
  assert.equal(createdOrders[0].financialStatus, "paid");
  const [chkAfter] = await f.adminDb.select().from(checkouts).where(eq(checkouts.id, chk.id));
  assert.equal(chkAfter.status, "completed");
  const [opAfter] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operationKey, `paypal_confirm_${chk.id}`),
  ));
  assert.equal(opAfter.nextDueAt, null, "local checkout settlement clears nextDueAt atomically");

  const listedAfter = (await f.requestRecon(f.shopA.orgId, "", { method: "GET", token: f.ownerAKey })).json as unknown as ReconciliationListResponse;
  assert.equal(listedAfter.counts.unsettledConfirmed, 0);
  assert.equal(listedAfter.items.find(i => i.checkoutId === chk.id), undefined);
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${unsettledItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Second attempt after settled" }),
  })).status, 409);

  // 2. Generic non-refund confirm on a provider (Stripe) where local settlement cannot run inline:
  //    must reject when gateway unavailable (503), and when verified live must KEEP nextDueAt armed while checkout stays unsettled!
  const stripeCart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], "stripe-unsettled@example.org", addr);
  const stripeChkId = randomUUID();
  const stripeSessId = `cs_test_${randomUUID().slice(0, 8)}`;
  const stripePayId = `pi_test_${randomUUID().slice(0, 8)}`;
  const stripeConfirmKey = `stripe_confirm_${stripeChkId}`;
  const stripeConfirmDigest = digest(["stripe", "confirm", stripeConfirmKey]);
  await f.adminDb.insert(checkouts).values({
    orgId: f.shopA.orgId,
    id: stripeChkId,
    cartId: stripeCart.id,
    cartVersion: 1,
    status: "open",
    currency: "CAD",
    subtotalMinor: 2500n,
    totalMinor: 2500n,
    lines: [],
    paymentProvider: "stripe",
    providerAccountId: f.stripeAccount.id,
    merchantAccountId: f.stripeMerchant.id,
    providerSessionId: stripeSessId,
    expiresAt: new Date(f.now() + 3600_000),
    createdAt: new Date(f.now()),
  });
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.shopA.orgId,
    id: stripeConfirmDigest.slice(0, 32),
    money: { checkoutId: stripeChkId, sessionId: stripeSessId, minor: "2500", currency: "CAD" },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: new Date(f.now()),
  });
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "stripe",
    providerAccountId: f.stripeAccount.id,
    merchantAccountId: f.stripeMerchant.id,
    operationKey: stripeConfirmKey,
    operation: "confirm",
    requestDigest: stripeConfirmDigest,
    state: "unknown",
    remoteId: stripePayId,
    nextDueAt: null,
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const stripeConfirmOpId = encodeOperationId({
    kind: "op",
    provider: "stripe",
    providerAccountId: f.stripeAccount.id,
    merchantAccountId: f.stripeMerchant.id,
    operationKey: stripeConfirmKey,
  });

  // Without gateway registered, refuses unverified generic confirm (503).
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${stripeConfirmOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "No gateway" }),
  })).status, 503);

  // Register a verifying test double returning paid for stripePayId.
  const stripeStub = {
    route: {
      orgId: f.shopA.orgId,
      paymentProvider: "stripe" as const,
      accountId: f.stripeAccount.id,
      merchantAccountId: f.stripeMerchant.id,
      live: false,
    },
    async retrievePayment(id: string) {
      return {
        ok: true as const,
        value: {
          checkoutId: stripeChkId,
          sessionId: stripeSessId,
          paymentId: id,
          chargeId: id,
          amount: { currency: "CAD", minor: 2500n },
          state: "paid" as const,
        },
      };
    },
  } as unknown as PaymentGatewayPort;
  f.registerGatewayOverride(f.stripeMerchant.id, stripeStub);

  const stripeConfirmRes = await f.requestRecon(f.shopA.orgId, `/${stripeConfirmOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Verified Stripe PaymentIntent paid" }),
  });
  assert.equal(stripeConfirmRes.status, 200, stripeConfirmRes.text);
  assert.equal(stripeConfirmRes.json?.state, "reconciling");
  assert.equal(stripeConfirmRes.json?.resolutionStatus, "local_settlement_pending");
  assert.equal(stripeConfirmRes.json?.resolved, false);
  assert.equal(stripeConfirmRes.json?.providerStatus, "paid");
  assert.ok(typeof stripeConfirmRes.json?.nextDueAt === "string");
  const [stripeOpAfter] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, stripeConfirmKey));
  assert.equal(stripeOpAfter.state, "confirmed");
  assert.ok(stripeOpAfter.nextDueAt !== null, "generic confirm MUST keep nextDueAt armed while linked checkout remains unsettled");
  const listWithArmed = (await f.requestRecon(f.shopA.orgId, "", { method: "GET", token: f.ownerAKey })).json as unknown as ReconciliationListResponse;
  assert.equal(listWithArmed.counts.unsettledConfirmed, 1);
  const armedItem = listWithArmed.items.find(i => i.operationId === stripeConfirmOpId);
  assert.equal(armedItem?.state, "reconciling");
  assert.equal(armedItem?.reason, CONFIRMED_CHECKOUT_UNSETTLED_REASON);
  f.registerGatewayOverride(f.stripeMerchant.id, null);
});

test("PG18: P1-1 monotonic reversal retry keys advance cleanly on terminal failures without timestamp collision and reuse key while uncertain", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_retry_keys");
  const addr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };
  const tamperedShipping = {
    address: { address_line_1: "999 Changed Rd", admin_area_2: "Montreal", admin_area_1: "QC", postal_code: "H3A 1A1", country_code: "CA" },
  };

  async function createParkedMismatch(email: string) {
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], email, addr);
    const html = await (await f.checkoutApp.request(`/checkouts/cn/${cart.token}?key=${cart.key}`)).text();
    const sess = /data-session-id="([^"]+)"/.exec(html)![1];
    const rev = /data-revision="([^"]+)"/.exec(html)![1];
    f.fakePayPal.approve(sess);
    f.setPayPalMutator((_url, body) => {
      f.fakePayPal.orders.get(sess)!.purchase_units[0].shipping = tamperedShipping;
      body.purchase_units[0].shipping = tamperedShipping;
    });
    assert.equal((await f.checkoutApp.request(`/checkouts/cn/${cart.token}/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: f.deps.checkoutOrigin },
      body: JSON.stringify({ key: cart.key, sessionId: sess, revision: rev, orderID: sess, email }),
    })).status, 200);
    f.setPayPalMutator(undefined);
    await pollPayPalOperations(f.appDb, f.makePayPalGateway(), new Date(f.now() + 1_000));
    const [chk] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.shopA.orgId), eq(checkouts.providerSessionId, sess)));
    const opKey = `paypal_confirm_${chk.id}`;
    const opId = encodeOperationId({
      kind: "op",
      provider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: opKey,
    });
    return { chk, opKey, opId };
  }

  // 1. Back-to-back synchronous FAILED retries in the same second advance monotonically: attempt 1 -> _a2 -> _a3.
  const c1 = await createParkedMismatch("retry-mono@example.org");
  f.fakePayPal.nextRefundStatus = "FAILED";
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${c1.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Reversal attempt 1" }),
  })).status, 409);

  f.fakePayPal.nextRefundStatus = "FAILED";
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${c1.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Reversal attempt 2" }),
  })).status, 409);

  const [parentOpRow] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, c1.opKey));
  const [attempt1Snap] = await f.adminDb.select().from(paymentSnapshots).where(and(
    eq(paymentSnapshots.orgId, f.shopA.orgId),
    eq(paymentSnapshots.id, reconciliationReversalAttemptSnapshotId(parentOpRow.requestDigest, 1)),
  ));
  const [attempt2Snap] = await f.adminDb.select().from(paymentSnapshots).where(and(
    eq(paymentSnapshots.orgId, f.shopA.orgId),
    eq(paymentSnapshots.id, reconciliationReversalAttemptSnapshotId(parentOpRow.requestDigest, 2)),
  ));
  assert.equal((attempt1Snap?.money as Record<string, unknown>)?.reversalAttempt, 1);
  assert.equal((attempt2Snap?.money as Record<string, unknown>)?.reversalAttempt, 2);

  // Attempt 3 succeeds immediately!
  const attempt3Res = await f.requestRecon(f.shopA.orgId, `/${c1.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Reversal attempt 3" }),
  });
  assert.equal(attempt3Res.status, 200, attempt3Res.text);
  assert.equal(attempt3Res.json?.state, "refused");

  const childOps = await f.adminDb.select({ key: providerOperations.operationKey }).from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operation, "refund")));
  const keys = new Set(childOps.map(r => r.key));
  assert.ok(keys.has(reversalOperationKey("recon_refund", c1.opKey, 1)));
  assert.ok(keys.has(reversalOperationKey("recon_refund", c1.opKey, 2)));
  assert.ok(keys.has(reversalOperationKey("recon_refund", c1.opKey, 3)));
  assert.equal((await f.adminDb.select().from(checkouts).where(eq(checkouts.id, c1.chk.id)))[0].status, "expired");

  // 2. Uncertain reversal attempt (timeout after PayPal accepted refund) MUST reuse attempt 1 and NEVER issue a duplicate refund!
  const c2 = await createParkedMismatch("retry-uncertain@example.org");
  f.fakePayPal.fault("timeout", /\/refund$/);
  const timedOutRev = await f.requestRecon(f.shopA.orgId, `/${c2.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Reversal times out after provider write" }),
  });
  assert.equal(timedOutRev.status, 502, timedOutRev.text);
  const refundsBeforeRetry = f.fakePayPal.refunds.size;

  const recoveredRev = await f.requestRecon(f.shopA.orgId, `/${c2.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Retry after timeout" }),
  });
  assert.equal(recoveredRev.status, 200, recoveredRev.text);
  assert.equal(recoveredRev.json?.state, "refused");
  assert.equal(f.fakePayPal.refunds.size, refundsBeforeRetry, "retry after uncertain reversal MUST NOT create a second refund");
  const c2Attempt2 = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operationKey, reversalOperationKey("recon_refund", c2.opKey, 2)),
  ));
  assert.equal(c2Attempt2.length, 0, "must not advance reversal attempt while attempt 1 is uncertain");

  // 3. Uncertain reversal where provider never created the refund (503 -> child op stays unknown):
  //    retry MUST NOT advance to _a2 while attempt 1 outcome is still unknown!
  const c3 = await createParkedMismatch("retry-still-unknown@example.org");
  f.fakePayPal.fault("503", /\/refund$/);
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${c3.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Reversal 503" }),
  })).status, 502);
  const retryWhileUnknown = await f.requestRecon(f.shopA.orgId, `/${c3.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Retry while attempt 1 still unknown" }),
  });
  assert.equal(retryWhileUnknown.status, 409, retryWhileUnknown.text);
  const c3Attempt2 = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operationKey, reversalOperationKey("recon_refund", c3.opKey, 2)),
  ));
  assert.equal(c3Attempt2.length, 0);
});

test("PG18: P1-2 Braintree reversal marks confirm refused before releasing checkout in both API and poller, and surfaces release failure", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_bt_release");

  async function seedOpenBraintreeCheckoutWithAmbiguousConfirm(settleSale: boolean) {
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }]);
    const checkoutId = randomUUID();
    const createdAt = new Date(f.now());
    await f.adminDb.update(carts).set({ status: "checking_out" }).where(eq(carts.id, cart.id));
    await f.adminDb.insert(checkouts).values({
      orgId: f.shopA.orgId,
      id: checkoutId,
      cartId: cart.id,
      cartVersion: 1,
      status: "open",
      currency: "CAD",
      subtotalMinor: 2500n,
      totalMinor: 2500n,
      lines: [],
      paymentProvider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      expiresAt: new Date(f.now() + 3600_000),
      createdAt,
    });
    await f.adminDb.insert(inventoryReservations).values({
      orgId: f.shopA.orgId,
      id: randomUUID(),
      checkoutId,
      variantId: f.shopA.B.id,
      locationId: f.shopA.locationId,
      quantity: 1,
      status: "active",
      expiresAt: new Date(f.now() + 3600_000),
      createdAt,
    });
    await f.adminDb.update(inventoryLevels).set({ reserved: 1 }).where(and(
      eq(inventoryLevels.orgId, f.shopA.orgId),
      eq(inventoryLevels.variantId, f.shopA.B.id),
      eq(inventoryLevels.locationId, f.shopA.locationId),
    ));
    const sess = await f.btGateway.createSession({
      key: `bt-sess-${checkoutId}`,
      checkoutId,
      snapshotId: checkoutId,
      method: "embedded",
      capture: "auto",
      amount: { currency: "CAD", minor: 2500n },
      returnUrl: "https://shop.example/return",
    }, call);
    assert.ok(sess.ok);
    const confirmKey = `bt-conf-${checkoutId}`;
    f.fakeBraintree.loseNextResponse = true;
    const lost = await f.btGateway.confirm({
      key: confirmKey,
      sessionId: sess.value.id,
      token: f.fakeBraintree.nonce("card"),
    }, call);
    assert.equal(lost.ok, false);
    const sale = [...f.fakeBraintree.transactions.values()].find(tx => tx.orderId === confirmKey)!;
    assert.ok(sale);
    if (settleSale) f.fakeBraintree.settle(sale.id);
    // Record remoteId while keeping operation ambiguous/unknown (e.g. awaiting operator decision).
    await f.adminDb.update(providerOperations).set({
      state: "unknown",
      remoteId: sale.id,
      nextDueAt: null,
    }).where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, confirmKey)));
    const opId = encodeOperationId({
      kind: "op",
      provider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      operationKey: confirmKey,
    });
    return { cart, checkoutId, confirmKey, opId, sale };
  }

  // 1. Synchronous reversal (unsettled sale voided immediately by reconciliation-api.ts):
  //    confirm op MUST be marked refused BEFORE releaseCheckout so reservation releases and checkout expires!
  const syncCase = await seedOpenBraintreeCheckoutWithAmbiguousConfirm(false);
  const syncRes = await f.requestRecon(f.shopA.orgId, `/${syncCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Reverse ambiguous Braintree sale" }),
  });
  assert.equal(syncRes.status, 200, syncRes.text);
  assert.equal(syncRes.json?.state, "refused");
  const [syncOpAfter] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, syncCase.confirmKey));
  assert.equal(syncOpAfter.state, "refused");
  assert.equal(syncOpAfter.nextDueAt, null);
  const [syncChkAfter] = await f.adminDb.select().from(checkouts).where(eq(checkouts.id, syncCase.checkoutId));
  assert.equal(syncChkAfter.status, "expired", "Braintree checkout MUST become terminal expired after reversal");
  const [syncResAfter] = await f.adminDb.select().from(inventoryReservations).where(eq(inventoryReservations.checkoutId, syncCase.checkoutId));
  assert.equal(syncResAfter.status, "released", "Braintree inventory reservation MUST be released after reversal");
  const [syncLevelAfter] = await f.adminDb.select().from(inventoryLevels).where(and(
    eq(inventoryLevels.orgId, f.shopA.orgId),
    eq(inventoryLevels.variantId, f.shopA.B.id),
  ));
  assert.equal(syncLevelAfter.reserved, 0);
  assert.equal((await f.adminDb.select().from(carts).where(eq(carts.id, syncCase.cart.id)))[0].status, "open");

  // 2. Asynchronous reversal (settled sale -> credit pending -> settled -> braintree-poller.ts):
  const asyncCase = await seedOpenBraintreeCheckoutWithAmbiguousConfirm(true);
  const asyncStart = await f.requestRecon(f.shopA.orgId, `/${asyncCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Refund settled ambiguous Braintree sale" }),
  });
  assert.equal(asyncStart.status, 200, asyncStart.text);
  assert.equal(asyncStart.json?.state, "reconciling");
  const creditId = String(asyncStart.json?.providerReferenceId ?? "");
  assert.ok(creditId);
  assert.equal((await f.adminDb.select().from(checkouts).where(eq(checkouts.id, asyncCase.checkoutId)))[0].status, "open");

  f.fakeBraintree.settle(creditId);
  await pollBraintreeTransactions(f.appDb, f.btGateway, f.shopA.orgId, new Date(f.now() + 60_000));
  const [asyncOpAfter] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, asyncCase.confirmKey));
  assert.equal(asyncOpAfter.state, "refused");
  assert.equal(asyncOpAfter.lastErrorCode, "reconciled_refunded");
  assert.equal(asyncOpAfter.nextDueAt, null);
  const [asyncChkAfter] = await f.adminDb.select().from(checkouts).where(eq(checkouts.id, asyncCase.checkoutId));
  assert.equal(asyncChkAfter.status, "expired", "poller MUST mark confirm refused before releasing Braintree checkout");
  const [asyncResAfter] = await f.adminDb.select().from(inventoryReservations).where(eq(inventoryReservations.checkoutId, asyncCase.checkoutId));
  assert.equal(asyncResAfter.status, "released");

  // 3. Release failure is NEVER silently ignored: when a sibling active confirm op blocks releaseCheckout,
  //    API keeps op scheduled with checkout_release_failed and surfaces checkoutReleased: false; poller finishes once unblocked!
  const blockedCase = await seedOpenBraintreeCheckoutWithAmbiguousConfirm(false);
  const siblingKey = `bt-sibling-${blockedCase.checkoutId}`;
  const siblingDigest = digest(["bt-sibling", siblingKey]);
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.shopA.orgId,
    id: siblingDigest.slice(0, 32),
    money: { checkoutId: blockedCase.checkoutId, minor: "2500", currency: "CAD" },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: new Date(f.now()),
  });
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: siblingKey,
    operation: "confirm",
    requestDigest: siblingDigest,
    state: "unknown",
    nextDueAt: null,
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });

  const blockedRes = await f.requestRecon(f.shopA.orgId, `/${blockedCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Reversal with blocked checkout release" }),
  });
  assert.equal(blockedRes.status, 200, blockedRes.text);
  assert.equal(blockedRes.json?.state, "reconciling");
  assert.equal(blockedRes.json?.checkoutReleased, false);
  const [blockedOp] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, blockedCase.confirmKey));
  assert.equal(blockedOp.state, "unknown");
  assert.equal(blockedOp.lastErrorCode, CHECKOUT_RELEASE_FAILED_ERROR);
  assert.ok(blockedOp.nextDueAt !== null, "failed checkout release MUST stay scheduled for retry");
  assert.equal((await f.adminDb.select().from(checkouts).where(eq(checkouts.id, blockedCase.checkoutId)))[0].status, "open");

  // Clear the blocking sibling op -> poller retries checkout release and closes cleanly!
  await f.adminDb.update(providerOperations).set({ state: "refused", nextDueAt: null })
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, siblingKey)));
  await pollBraintreeTransactions(f.appDb, f.btGateway, f.shopA.orgId, new Date(f.now() + 60_000));
  const [unblockedOp] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, blockedCase.confirmKey));
  assert.equal(unblockedOp.state, "refused");
  assert.equal(unblockedOp.nextDueAt, null);
  assert.equal((await f.adminDb.select().from(checkouts).where(eq(checkouts.id, blockedCase.checkoutId)))[0].status, "expired");
  assert.equal((await f.adminDb.select().from(inventoryReservations).where(eq(inventoryReservations.checkoutId, blockedCase.checkoutId)))[0].status, "released");
});

test("PG18: P1-2 complete SQL counts over >200 ops, cursor pagination, workerHealth, and late_credit_after_failed_refund resolution", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_paging");

  // Seed 215 unresolved operations (70 needs_manual_resolution, 75 reconciling, 70 unknown), with oldest createdAt on the very first item.
  const baseTime = new Date("2026-01-01T00:00:00.000Z");
  const rows = [];
  for (let i = 0; i < 215; i++) {
    const key = `paging-op-${String(i).padStart(4, "0")}`;
    const createdAt = new Date(baseTime.getTime() + i * 1_000);
    const updatedAt = new Date(baseTime.getTime() + i * 1_000);
    const bucket = i < 70 ? "manual" : i < 145 ? "reconciling" : "unknown";
    rows.push({
      orgId: f.shopA.orgId,
      paymentProvider: "stripe" as const,
      providerAccountId: f.stripeAccount.id,
      merchantAccountId: f.stripeMerchant.id,
      operationKey: key,
      operation: "refund",
      requestDigest: digest(["paging", key]),
      state: bucket === "reconciling" ? "confirmed" : "unknown",
      lastErrorCode: bucket === "manual" ? "manual_review" : null,
      nextDueAt: bucket === "manual" ? null : new Date(baseTime.getTime() + 3600_000),
      createdAt,
      updatedAt,
    });
  }
  await f.adminDb.insert(providerOperations).values(rows);

  // Invalid limit / cursor rejected with 400.
  assert.equal((await f.requestRecon(f.shopA.orgId, "?limit=0", { method: "GET", token: f.ownerAKey })).status, 400);
  assert.equal((await f.requestRecon(f.shopA.orgId, "?limit=201", { method: "GET", token: f.ownerAKey })).status, 400);
  assert.equal((await f.requestRecon(f.shopA.orgId, "?cursor=not-valid-base64", { method: "GET", token: f.ownerAKey })).status, 400);

  // Walk ALL 215 items using limit=50 + cursor pagination; verify counts and workerHealth cover ALL 215 rows on every page!
  const seen = new Set<string>();
  const pageSizes: number[] = [];
  let cursor: string | null = null;
  do {
    const qs = cursor ? `?limit=50&cursor=${encodeURIComponent(cursor)}` : "?limit=50";
    const res = await f.requestRecon(f.shopA.orgId, qs, { method: "GET", token: f.ownerAKey });
    assert.equal(res.status, 200, res.text);
    const body = res.json as unknown as ReconciliationListResponse;
    assert.equal(body.counts.total, 215);
    assert.equal(body.counts.needsManualResolution, 70);
    assert.equal(body.counts.reconciling, 75);
    assert.equal(body.counts.unknown, 70);
    assert.equal(body.counts.unsettledConfirmed, 0);
    assert.equal(body.workerHealth.backlogCount, 215);
    assert.equal(body.workerHealth.oldestUnresolvedAt, baseTime.toISOString());
    pageSizes.push(body.items.length);
    for (const item of body.items) {
      assert.equal(seen.has(item.operationId), false, `duplicate item ${item.operationId} across pages`);
      seen.add(item.operationId);
    }
    cursor = body.nextCursor;
  } while (cursor !== null);

  assert.deepEqual(pageSizes, [50, 50, 50, 50, 15]);
  assert.equal(seen.size, 215);

  // Late settled Braintree credit after failed refund surfaces in API and resolves cleanly once operator confirms live settlement.
  const btOrder = await f.placeBraintreeOrder(2500n);
  const btCredit = (await f.fakeBraintree.transaction.refund(btOrder.paymentId, "6.00")).transaction!;
  f.fakeBraintree.settle(btCredit.id);
  const failedRefundId = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: failedRefundId,
    orderId: btOrder.orderId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    providerPaymentId: btOrder.paymentId,
    providerRefundId: btCredit.id,
    status: "failed",
    amountMinor: 600n,
    createdAt: new Date(f.now()),
  });
  await f.adminDb.transaction(tx => settleDirectRefund(tx, {
    kind: "refund",
    route: f.btRoute,
    version: 1,
    eventId: `late:${randomUUID()}`,
    occurredAt: new Date(f.now()).toISOString(),
    providerPaymentId: btOrder.paymentId,
    providerRefundId: btCredit.id,
    refund: { id: btCredit.id, paymentId: btOrder.paymentId, amount: { minor: 600n, currency: "CAD" }, status: "succeeded" },
  }, new Date(f.now())));

  const btQueue = (await f.requestRecon(f.shopA.orgId, "?provider=braintree", { method: "GET", token: f.ownerAKey })).json as unknown as ReconciliationListResponse;
  const lateItem = btQueue.items.find(i => i.reason === LATE_CREDIT_AFTER_FAILED_REFUND_ERROR);
  assert.ok(lateItem, "late_credit_after_failed_refund must surface in reconciliation queue");
  assert.equal(lateItem.state, "needs_manual_resolution");
  assert.equal(lateItem.providerOperationId, btCredit.id);

  // mark_failed rejected while Braintree reports settled.
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${lateItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Cannot mark settled late credit failed" }),
  })).status, 409);

  // Operator confirms after live Braintree verification -> updates refund & order totals and closes finding!
  const confirmLate = await f.requestRecon(f.shopA.orgId, `/${lateItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Confirmed late Braintree credit settled in Control Panel" }),
  });
  assert.equal(confirmLate.status, 200, confirmLate.text);
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, failedRefundId)))[0].status, "succeeded");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, btOrder.orderId)))[0].refundedMinor, 600n);
});

test("PG18: PayPal refund_or_void releases P0-4 crash-window checkouts (version > 1, providerPaymentId = null) and checkout_release_failed NEVER places an order via pollPayPalOperations", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_pp_release_p04");
  const addr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };

  async function seedCrashWindowPayPalCheckout(email: string) {
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], email, addr);
    const html = await (await f.checkoutApp.request(`/checkouts/cn/${cart.token}?key=${cart.key}`)).text();
    const sessId = /data-session-id="([^"]+)"/.exec(html)![1];
    const [chk] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.shopA.orgId), eq(checkouts.providerSessionId, sessId)));
    assert.ok(chk);
    // Simulate claimCheckoutRevision having bumped version to 2 before gateway.confirm, then crash before applyGatewayCheckout bound providerPaymentId.
    await f.adminDb.update(checkouts).set({ version: 2, providerPaymentId: null }).where(eq(checkouts.id, chk.id));
    f.fakePayPal.approve(sessId);
    const confirmKey = `paypal_confirm_${chk.id}`;
    const confirmed = await f.makePayPalGateway().confirm({ key: confirmKey, sessionId: sessId, token: sessId }, call);
    assert.ok(confirmed.ok && confirmed.value.paymentId);
    const [chkCrash] = await f.adminDb.select().from(checkouts).where(eq(checkouts.id, chk.id));
    assert.equal(chkCrash.status, "open");
    assert.equal(chkCrash.version, 2);
    assert.equal(chkCrash.providerPaymentId, null);
    const opId = encodeOperationId({
      kind: "op",
      provider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: confirmKey,
    });
    return { chk: chkCrash, sessId, confirmKey, opId, captureId: confirmed.value.paymentId };
  }

  // Case A: P0-4 crash window (version > 1, providerPaymentId IS NULL) releases cleanly via refund_or_void.
  const cleanCase = await seedCrashWindowPayPalCheckout("pp-p04-clean@example.org");
  const cleanRev = await f.requestRecon(f.shopA.orgId, `/${cleanCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Reverse crashed PayPal capture before order placement" }),
  });
  assert.equal(cleanRev.status, 200, cleanRev.text);
  assert.equal(cleanRev.json?.state, "refused");
  const [cleanChkAfter] = await f.adminDb.select().from(checkouts).where(eq(checkouts.id, cleanCase.chk.id));
  assert.equal(cleanChkAfter.status, "expired", "PayPal checkout in P0-4 crash window (version > 1, providerPaymentId = null) MUST release cleanly");
  const [cleanResAfter] = await f.adminDb.select().from(inventoryReservations).where(eq(inventoryReservations.checkoutId, cleanCase.chk.id));
  assert.equal(cleanResAfter.status, "released");
  await pollPayPalOperations(f.appDb, f.makePayPalGateway(), new Date(Date.now() + 60_000));
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.checkoutId, cleanCase.chk.id))).length, 0);

  // Case B: When releaseCheckout fails (blocked by a live agentPaymentAttempts row), POST returns state=reconciling & checkoutReleased=false,
  // GET /reconciliation agrees on state=reconciling, findOperation returns ok(null), and pollPayPalOperations NEVER places an order on the refunded payment!
  const blockedCase = await seedCrashWindowPayPalCheckout("pp-p04-blocked@example.org");
  await f.adminDb.insert(agentPaymentAttempts).values({
    orgId: f.shopA.orgId,
    id: randomUUID(),
    checkoutId: blockedCase.chk.id,
    providerKey: `block-release-${blockedCase.chk.id}`,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    status: "pending",
    amountMinor: blockedCase.chk.totalMinor!,
    currency: "CAD",
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });

  const blockedRev = await f.requestRecon(f.shopA.orgId, `/${blockedCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Reverse PayPal capture with blocked release" }),
  });
  assert.equal(blockedRev.status, 200, blockedRev.text);
  assert.equal(blockedRev.json?.state, "reconciling");
  assert.equal(blockedRev.json?.checkoutReleased, false);

  const [blockedOp] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, blockedCase.confirmKey));
  assert.equal(blockedOp.state, "unknown");
  assert.equal(blockedOp.lastErrorCode, CHECKOUT_RELEASE_FAILED_ERROR);
  assert.ok(blockedOp.nextDueAt !== null);

  // GET /payments/reconciliation classification matches POST response state ("reconciling" while nextDueAt !== null).
  const queueWhileBlocked = (await f.requestRecon(f.shopA.orgId, "?provider=paypal", { method: "GET", token: f.ownerAKey })).json as unknown as ReconciliationListResponse;
  const blockedItem = queueWhileBlocked.items.find(i => i.operationId === blockedCase.opId);
  assert.equal(blockedItem?.state, "reconciling");
  assert.equal(blockedItem?.reason, CHECKOUT_RELEASE_FAILED_ERROR);

  // Confirming an already-reversed checkout_release_failed op is refused with 409.
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${blockedCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Must never confirm refunded payment" }),
  })).status, 409);

  // findOperation MUST return ok(null) immediately (never re-querying getOrder and mapping REFUNDED -> "paid").
  const foundBlocked = await f.makePayPalGateway().findOperation(blockedCase.confirmKey, call);
  assert.deepEqual(foundBlocked, { ok: true, value: null });

  // Running pollPayPalOperations while still blocked MUST NOT place an order and keeps checkout_release_failed scheduled.
  await pollPayPalOperations(f.appDb, f.makePayPalGateway(), new Date(Date.now() + 60_000));
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.checkoutId, blockedCase.chk.id))).length, 0, "pollPayPalOperations MUST NEVER place a paid order on a refunded checkout_release_failed payment");
  const [stillBlockedOp] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, blockedCase.confirmKey));
  assert.equal(stillBlockedOp.state, "unknown");
  assert.equal(stillBlockedOp.lastErrorCode, CHECKOUT_RELEASE_FAILED_ERROR);
  assert.ok(stillBlockedOp.nextDueAt !== null);

  // Unblock releaseCheckout -> next pollPayPalOperations retries release only, expires checkout, releases stock, marks refused/reconciled_refunded, and STILL creates 0 orders!
  await f.adminDb.update(agentPaymentAttempts).set({ status: "declined" })
    .where(and(eq(agentPaymentAttempts.orgId, f.shopA.orgId), eq(agentPaymentAttempts.checkoutId, blockedCase.chk.id)));
  await pollPayPalOperations(f.appDb, f.makePayPalGateway(), new Date(stillBlockedOp.nextDueAt!.getTime() + 1_000));
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.checkoutId, blockedCase.chk.id))).length, 0);
  const [releasedChk] = await f.adminDb.select().from(checkouts).where(eq(checkouts.id, blockedCase.chk.id));
  assert.equal(releasedChk.status, "expired");
  const [releasedRes] = await f.adminDb.select().from(inventoryReservations).where(eq(inventoryReservations.checkoutId, blockedCase.chk.id));
  assert.equal(releasedRes.status, "released");
  const [doneOp] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, blockedCase.confirmKey));
  assert.equal(doneOp.state, "refused");
  assert.equal(doneOp.lastErrorCode, "reconciled_refunded");
  assert.equal(doneOp.nextDueAt, null);
});

test("PG18: P0-1 refund_or_void enforces positive ownership (different & identical amounts, missing metadata), persists durable claim BEFORE provider write, and survives settlement races without double-refund", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_p01_ownership");
  const addr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };

  async function seedPayPalCheckout(qty: number, email: string, captureAtPayPal: boolean) {
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: qty }], [], email, addr);
    const html = await (await f.checkoutApp.request(`/checkouts/cn/${cart.token}?key=${cart.key}`)).text();
    const sessId = /data-session-id="([^"]+)"/.exec(html)![1];
    const [chk] = await f.adminDb.select().from(checkouts)
      .where(and(eq(checkouts.orgId, f.shopA.orgId), eq(checkouts.providerSessionId, sessId)));
    assert.ok(chk);
    const confirmKey = `paypal_confirm_${chk.id}`;
    if (captureAtPayPal) {
      f.fakePayPal.approve(sessId);
      const paid = await f.makePayPalGateway().confirm({ key: confirmKey, sessionId: sessId, token: sessId }, call);
      assert.ok(paid.ok && paid.value.paymentId);
      return { chk, sessId, confirmKey, captureId: paid.value.paymentId };
    }
    const reqDigest = paypalOperationDigest(f.ppRoute, "confirm", confirmKey, { sessionId: sessId });
    const at = new Date(f.now());
    await f.adminDb.insert(paymentSnapshots).values({
      orgId: f.shopA.orgId,
      id: paypalRequestSnapshotId(reqDigest),
      money: { operation: "confirm", sessionId: sessId },
      currency: "CAD",
      lines: [],
      tax: {},
      createdAt: at,
    });
    await f.adminDb.insert(providerOperations).values({
      orgId: f.shopA.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: confirmKey,
      operation: "confirm",
      requestDigest: reqDigest,
      state: "unknown",
      remoteId: null,
      nextDueAt: at,
      createdAt: at,
      updatedAt: at,
    });
    const opId = encodeOperationId({
      kind: "op",
      provider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: confirmKey,
    });
    return { chk, sessId, confirmKey, opId, captureId: null as string | null };
  }

  // 1. PayPal: Checkout A (1x) vs Checkout B (2x, different amount) -> supplying B's capture on A's unresolved op MUST be refused with 0 refunds!
  const ppDiffA = await seedPayPalCheckout(1, "pp-p01-a1@example.org", false);
  const ppDiffB = await seedPayPalCheckout(2, "pp-p01-b1@example.org", true);
  assert.notEqual(ppDiffA.chk.totalMinor, ppDiffB.chk.totalMinor);
  const ppRefundsBeforeDiff = f.fakePayPal.refunds.size;
  const ppDiffRes = await f.requestRecon(f.shopA.orgId, `/${ppDiffA.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "refund_or_void",
      providerReferenceId: ppDiffB.captureId!,
      reason: "Operator mistyped Checkout B capture onto Checkout A",
    }),
  });
  assert.equal(ppDiffRes.status, 409, ppDiffRes.text);
  assert.equal(f.fakePayPal.refunds.size, ppRefundsBeforeDiff, "PayPal different-amount cross-checkout reversal MUST issue 0 external refunds");

  // 2. PayPal: Checkout A (1x) vs Checkout B (1x, IDENTICAL amount) -> supplying B's capture on A's unresolved op MUST be refused with 0 refunds!
  const ppSameA = await seedPayPalCheckout(1, "pp-p01-a2@example.org", false);
  const ppSameB = await seedPayPalCheckout(1, "pp-p01-b2@example.org", true);
  assert.equal(ppSameA.chk.totalMinor, ppSameB.chk.totalMinor);
  const ppRefundsBeforeSame = f.fakePayPal.refunds.size;
  const ppSameRes = await f.requestRecon(f.shopA.orgId, `/${ppSameA.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "refund_or_void",
      providerReferenceId: ppSameB.captureId!,
      reason: "Operator mistyped same-amount Checkout B capture onto Checkout A",
    }),
  });
  assert.equal(ppSameRes.status, 409, ppSameRes.text);
  assert.equal(f.fakePayPal.refunds.size, ppRefundsBeforeSame, "PayPal identical-amount cross-checkout reversal MUST issue 0 external refunds");

  // 3. Braintree: different amounts (C$10 vs C$20) AND identical amounts (C$10 vs C$10) -> REFUSED with 0 external writes!
  async function seedBraintreeUnresolvedConfirm(amountMinor: bigint) {
    const checkoutId = randomUUID();
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }]);
    const createdAt = new Date(f.now());
    await f.adminDb.insert(checkouts).values({
      orgId: f.shopA.orgId,
      id: checkoutId,
      cartId: cart.id,
      cartVersion: 1,
      status: "open",
      currency: "CAD",
      subtotalMinor: amountMinor,
      totalMinor: amountMinor,
      lines: [],
      paymentProvider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      expiresAt: new Date(f.now() + 3600_000),
      createdAt,
    });
    const sess = await f.btGateway.createSession({
      key: `bt-p01-sess-${checkoutId}`,
      checkoutId,
      snapshotId: checkoutId,
      method: "embedded",
      capture: "auto",
      amount: { currency: "CAD", minor: amountMinor },
      returnUrl: "https://shop.example/return",
    }, call);
    assert.ok(sess.ok);
    const confirmKey = `bt-p01-conf-${checkoutId}`;
    f.fakeBraintree.timeoutNext = true;
    const timed = await f.btGateway.confirm({
      key: confirmKey,
      sessionId: sess.value.id,
      token: f.fakeBraintree.nonce("card"),
    }, call);
    assert.equal(timed.ok, false);
    const opId = encodeOperationId({
      kind: "op",
      provider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      operationKey: confirmKey,
    });
    return { checkoutId, sessionId: sess.value.id, confirmKey, opId };
  }

  const btA10 = await seedBraintreeUnresolvedConfirm(1000n);
  const btB20 = await f.placeBraintreeOrder(2000n);
  const btB10 = await f.placeBraintreeOrder(1000n);
  const btTxBefore = f.fakeBraintree.transactions.size;
  f.fakeBraintree.hideSearchResults = true;

  const btDiffRes = await f.requestRecon(f.shopA.orgId, `/${btA10.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "refund_or_void",
      providerReferenceId: btB20.paymentId,
      reason: "Cross-checkout different amount Braintree reversal",
    }),
  });
  assert.equal(btDiffRes.status, 409, btDiffRes.text);
  assert.equal(f.fakeBraintree.transactions.size, btTxBefore, "Braintree different-amount cross-checkout reversal MUST issue 0 external refunds");

  const btSameRes = await f.requestRecon(f.shopA.orgId, `/${btA10.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "refund_or_void",
      providerReferenceId: btB10.paymentId,
      reason: "Cross-checkout identical amount Braintree reversal",
    }),
  });
  assert.equal(btSameRes.status, 409, btSameRes.text);
  assert.equal(f.fakeBraintree.transactions.size, btTxBefore, "Braintree identical-amount cross-checkout reversal MUST issue 0 external refunds");
  f.fakeBraintree.hideSearchResults = false;

  // 4. Missing ownership metadata on live.value -> REFUSED BEFORE gateway.refund/void is ever called!
  const missingMetaCase = await seedPayPalCheckout(1, "pp-p01-missing-meta@example.org", true);
  const missingMetaOpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: missingMetaCase.confirmKey,
  });
  let missingMetaRefundCalls = 0;
  const realPpForMissing = f.makePayPalGateway();
  f.registerGatewayOverride(f.ppMerchant.id, {
    ...realPpForMissing,
    async retrievePayment(id: string) {
      return {
        ok: true as const,
        value: {
          state: "paid" as const,
          amount: { currency: "CAD", minor: missingMetaCase.chk.totalMinor! },
          sessionId: null,
          paymentId: id,
          chargeId: id,
          checkoutId: "",
        },
      };
    },
    async refund() {
      missingMetaRefundCalls += 1;
      throw new Error("refund must never be called when ownership metadata is missing");
    },
  } as unknown as PaymentGatewayPort);
  const missingMetaRes = await f.requestRecon(f.shopA.orgId, `/${missingMetaOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Missing ownership metadata test" }),
  });
  f.registerGatewayOverride(f.ppMerchant.id, null);
  assert.equal(missingMetaRes.status, 409, missingMetaRes.text);
  assert.equal(missingMetaRefundCalls, 0);

  // 5. Durable reversal claim MUST be persisted in provider_operations BEFORE gateway.refund() runs,
  //    using verified expectedAmount, and blocking concurrent second refund_or_void!
  const claimCase = await seedPayPalCheckout(1, "pp-p01-claim@example.org", true);
  const claimOpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: claimCase.confirmKey,
  });
  const expectedClaimKey = reversalClaimKey(reversalOperationKey("recon_refund", claimCase.confirmKey, 1));
  let claimObservedBeforeWrite = false;
  let concurrentStatus = 0;
  let observedRefundAmount: bigint | null = null;
  const realPpForClaim = f.makePayPalGateway();
  f.registerGatewayOverride(f.ppMerchant.id, {
    ...realPpForClaim,
    async refund(
      p: Parameters<PaymentGatewayPort["refund"]>[0],
      o: Parameters<PaymentGatewayPort["refund"]>[1],
    ) {
      observedRefundAmount = p.amount.minor;
      const [claimRow] = await f.adminDb.select().from(providerOperations).where(and(
        eq(providerOperations.orgId, f.shopA.orgId),
        eq(providerOperations.operationKey, expectedClaimKey),
      ));
      claimObservedBeforeWrite = Boolean(
        claimRow
        && claimRow.operation === REVERSAL_CLAIM_OPERATION
        && claimRow.state === "sent"
        && claimRow.remoteId === claimCase.captureId
        && claimRow.nextDueAt !== null,
      );
      const concurrent = await f.requestRecon(f.shopA.orgId, `/${claimOpId}/resolve`, {
        method: "POST",
        token: f.ownerAKey,
        idempotencyKey: randomUUID(),
        body: JSON.stringify({ resolution: "refund_or_void", reason: "Concurrent second reversal while claim active" }),
      });
      concurrentStatus = concurrent.status;
      return realPpForClaim.refund(p, o);
    },
  } as unknown as PaymentGatewayPort);
  const refundsBeforeClaim = f.fakePayPal.refunds.size;
  const claimRes = await f.requestRecon(f.shopA.orgId, `/${claimOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Verify durable claim before external refund" }),
  });
  f.registerGatewayOverride(f.ppMerchant.id, null);
  assert.equal(claimRes.status, 200, claimRes.text);
  assert.equal(claimObservedBeforeWrite, true, "durable reversal claim MUST exist in provider_operations BEFORE gateway.refund() executes");
  assert.equal(observedRefundAmount, claimCase.chk.totalMinor);
  assert.equal(concurrentStatus, 409, "concurrent second refund_or_void MUST be rejected while claim is in flight");
  assert.equal(f.fakePayPal.refunds.size, refundsBeforeClaim + 1, "must issue exactly 1 external refund");

  // 6. Race test: background settlement vs manual refund_or_void NEVER double-refunds or corrupts state!
  // 6a. Settlement finishes before refund_or_void -> refund_or_void returns 409 with 0 refunds!
  const raceSettledFirst = await seedPayPalCheckout(1, "pp-p01-race1@example.org", true);
  const race1OpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: raceSettledFirst.confirmKey,
  });
  await pollPayPalOperations(f.appDb, f.makePayPalGateway(), new Date(f.now() + 5_000));
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.checkoutId, raceSettledFirst.chk.id))).length, 1);
  const refundsBeforeRace1 = f.fakePayPal.refunds.size;
  const race1Rev = await f.requestRecon(f.shopA.orgId, `/${race1OpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Late reversal after background settlement" }),
  });
  assert.equal(race1Rev.status, 409, race1Rev.text);
  assert.equal(f.fakePayPal.refunds.size, refundsBeforeRace1, "settled order must NEVER be reversed by checkout refund_or_void");

  // 6b. Concurrent Promise.all(pollPayPalOperations, refund_or_void) -> at most 1 refund, consistent final state!
  const raceConcurrent = await seedPayPalCheckout(1, "pp-p01-race2@example.org", true);
  const race2OpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: raceConcurrent.confirmKey,
  });
  const refundsBeforeRace2 = f.fakePayPal.refunds.size;
  const [, revRaceRes] = await Promise.all([
    pollPayPalOperations(f.appDb, f.makePayPalGateway(), new Date(f.now() + 5_000)),
    f.requestRecon(f.shopA.orgId, `/${race2OpId}/resolve`, {
      method: "POST",
      token: f.ownerAKey,
      idempotencyKey: randomUUID(),
      body: JSON.stringify({ resolution: "refund_or_void", reason: "Concurrent reversal vs background poller" }),
    }),
  ]);
  const race2Orders = await f.adminDb.select().from(orders).where(eq(orders.checkoutId, raceConcurrent.chk.id));
  const race2RefundsIssued = f.fakePayPal.refunds.size - refundsBeforeRace2;
  assert.ok(race2RefundsIssued <= 1, "race must never double-refund");
  if (revRaceRes.status === 200) {
    assert.equal(race2RefundsIssued, 1);
    if (race2Orders.length === 1) {
      assert.match(race2Orders[0].attentionReason ?? "", /payment reversed after order placement/i);
    } else {
      const [chkDone] = await f.adminDb.select().from(checkouts).where(eq(checkouts.id, raceConcurrent.chk.id));
      assert.equal(chkDone.status, "expired");
    }
  } else {
    assert.equal(revRaceRes.status, 409, revRaceRes.text);
    assert.equal(race2RefundsIssued, 0);
    assert.equal(race2Orders.length, 1);
  }
});

test("PG18: P0-2 missing/empty provider lookup refuses mark_failed for BOTH PayPal and Braintree (refund-side and payment-side) keeping op and nextDueAt intact", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_p02_mark_failed");
  const armedDueAt = new Date(f.now() + 60_000);

  // 1. PayPal refund op without remoteId where findOperation returns null -> 409, op stays unknown & nextDueAt armed, local refund stays pending!
  const ppOrder = await f.placePayPalOrder(2500n);
  const ppRefundKey = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: ppRefundKey,
    orderId: ppOrder.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrder.paymentId,
    status: "pending",
    amountMinor: 500n,
    createdAt: new Date(f.now()),
  });
  const ppRefDigest = paypalOperationDigest(f.ppRoute, "refund", ppRefundKey, {
    paymentId: ppOrder.captureId,
    amount: { currency: "CAD", minor: "500" },
  });
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.shopA.orgId,
    id: paypalRequestSnapshotId(ppRefDigest),
    money: { operation: "refund", paymentId: ppOrder.captureId, amount: { currency: "CAD", minor: "500" } },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: new Date(f.now()),
  });
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ppRefundKey,
    operation: "refund",
    requestDigest: ppRefDigest,
    state: "unknown",
    remoteId: null,
    nextDueAt: armedDueAt,
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const ppRefOpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ppRefundKey,
  });

  const ppEmptyFail = await f.requestRecon(f.shopA.orgId, `/${ppRefOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Empty PayPal lookup must not mark failed" }),
  });
  assert.equal(ppEmptyFail.status, 409, ppEmptyFail.text);
  const [ppOpStillOpen] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, ppRefundKey));
  assert.equal(ppOpStillOpen.state, "unknown");
  assert.equal(ppOpStillOpen.operationKey, ppRefundKey);
  assert.equal(ppOpStillOpen.nextDueAt?.toISOString(), armedDueAt.toISOString(), "PayPal nextDueAt must stay armed after empty lookup");
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, ppRefundKey)))[0].status, "pending");

  // 2. Braintree refund op without remoteId where findOperation returns null -> 409, op stays unknown & nextDueAt armed, local refund stays pending!
  const btOrder = await f.placeBraintreeOrder(2500n);
  const btRefundKey = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: btRefundKey,
    orderId: btOrder.orderId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    providerPaymentId: btOrder.paymentId,
    status: "pending",
    amountMinor: 600n,
    createdAt: new Date(f.now()),
  });
  f.fakeBraintree.timeoutNext = true;
  assert.equal((await f.btGateway.refund({ key: btRefundKey, paymentId: btOrder.paymentId, amount: { currency: "CAD", minor: 600n } }, call)).ok, false);
  await f.adminDb.update(providerOperations).set({ nextDueAt: armedDueAt }).where(eq(providerOperations.operationKey, btRefundKey));
  const btRefOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: btRefundKey,
  });

  const btEmptyFail = await f.requestRecon(f.shopA.orgId, `/${btRefOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Empty Braintree lookup must not mark failed" }),
  });
  assert.equal(btEmptyFail.status, 409, btEmptyFail.text);
  const [btOpStillOpen] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, btRefundKey));
  assert.equal(btOpStillOpen.state, "unknown");
  assert.equal(btOpStillOpen.operationKey, btRefundKey);
  assert.equal(btOpStillOpen.nextDueAt?.toISOString(), armedDueAt.toISOString(), "Braintree nextDueAt must stay armed after empty lookup");
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, btRefundKey)))[0].status, "pending");

  // 3. Payment-side unbound confirm ops (remoteId = null) without positive terminal failure -> 409 with nextDueAt intact!
  const btUnboundChk = randomUUID();
  const btUnboundCart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }]);
  await f.adminDb.insert(checkouts).values({
    orgId: f.shopA.orgId,
    id: btUnboundChk,
    cartId: btUnboundCart.id,
    cartVersion: 1,
    status: "open",
    currency: "CAD",
    subtotalMinor: 1000n,
    totalMinor: 1000n,
    lines: [],
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    expiresAt: new Date(f.now() + 3600_000),
    createdAt: new Date(f.now()),
  });
  const btSess = await f.btGateway.createSession({
    key: `bt-p02-sess-${btUnboundChk}`,
    checkoutId: btUnboundChk,
    snapshotId: btUnboundChk,
    method: "embedded",
    capture: "auto",
    amount: { currency: "CAD", minor: 1000n },
    returnUrl: "https://shop.example/return",
  }, call);
  assert.ok(btSess.ok);
  const btConfKey = `bt-p02-conf-${btUnboundChk}`;
  f.fakeBraintree.timeoutNext = true;
  assert.equal((await f.btGateway.confirm({ key: btConfKey, sessionId: btSess.value.id, token: f.fakeBraintree.nonce("card") }, call)).ok, false);
  await f.adminDb.update(providerOperations).set({ nextDueAt: armedDueAt }).where(eq(providerOperations.operationKey, btConfKey));
  const btConfOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: btConfKey,
  });
  const btPayEmptyFail = await f.requestRecon(f.shopA.orgId, `/${btConfOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Empty payment lookup must not mark failed" }),
  });
  assert.equal(btPayEmptyFail.status, 409, btPayEmptyFail.text);
  const [btConfAfter] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, btConfKey));
  assert.equal(btConfAfter.state, "unknown");
  assert.equal(btConfAfter.nextDueAt?.toISOString(), armedDueAt.toISOString());

  // PayPal unbound confirm op whose order is still CREATED (not declined/voided/expired) -> 409 with nextDueAt intact!
  const ppUnboundChk = randomUUID();
  const ppSess = await f.makePayPalGateway().createSession({
    key: `pp-p02-sess-${ppUnboundChk}`,
    checkoutId: ppUnboundChk,
    snapshotId: ppUnboundChk,
    method: "paypal",
    capture: "auto",
    amount: { currency: "CAD", minor: 1000n },
    returnUrl: "https://shop.example/return",
  }, call);
  assert.ok(ppSess.ok);
  const ppConfKey = `paypal_confirm_${ppUnboundChk}`;
  const ppConfDigest = paypalOperationDigest(f.ppRoute, "confirm", ppConfKey, { sessionId: ppSess.value.id });
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.shopA.orgId,
    id: paypalRequestSnapshotId(ppConfDigest),
    money: { operation: "confirm", sessionId: ppSess.value.id },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: new Date(f.now()),
  });
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ppConfKey,
    operation: "confirm",
    requestDigest: ppConfDigest,
    state: "unknown",
    remoteId: null,
    nextDueAt: armedDueAt,
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const ppConfOpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ppConfKey,
  });
  const ppPayOpenFail = await f.requestRecon(f.shopA.orgId, `/${ppConfOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Open PayPal session must not mark failed" }),
  });
  assert.equal(ppPayOpenFail.status, 409, ppPayOpenFail.text);
  const [ppConfAfter] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, ppConfKey));
  assert.equal(ppConfAfter.state, "unknown");
  assert.equal(ppConfAfter.nextDueAt?.toISOString(), armedDueAt.toISOString());
});

test("PG18: P0-3 lookup errors (provider config/conflict with unknown:false, empty lookup) NEVER advance refund or void reversal attempts for PayPal or Braintree (0 second external writes)", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_p03_lookup_errors");
  const addr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };

  // 1. PayPal refund planner & void planner: config error (unknown:false), conflict error (unknown:false), empty lookup -> 409 & 0 second writes!
  async function seedPayPalConfirmedWithUnresolvedChild(mode: "refund" | "void") {
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], `p03-${mode}@example.org`, addr);
    const html = await (await f.checkoutApp.request(`/checkouts/cn/${cart.token}?key=${cart.key}`)).text();
    const sessId = /data-session-id="([^"]+)"/.exec(html)![1];
    const [chk] = await f.adminDb.select().from(checkouts)
      .where(and(eq(checkouts.orgId, f.shopA.orgId), eq(checkouts.providerSessionId, sessId)));
    f.fakePayPal.approve(sessId);
    const confirmKey = `paypal_confirm_${chk.id}`;
    const paid = await f.makePayPalGateway().confirm({ key: confirmKey, sessionId: sessId, token: sessId }, call);
    assert.ok(paid.ok && paid.value.paymentId);
    const childKey = reversalOperationKey(mode === "refund" ? "recon_refund" : "recon_void", confirmKey, 1);
    await f.adminDb.insert(providerOperations).values({
      orgId: f.shopA.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: childKey,
      operation: mode,
      requestDigest: paypalOperationDigest(f.ppRoute, mode, childKey, { paymentId: paid.value.paymentId }),
      state: "unknown",
      remoteId: null,
      nextDueAt: new Date(f.now()),
      createdAt: new Date(f.now()),
      updatedAt: new Date(f.now()),
    });
    const opId = encodeOperationId({
      kind: "op",
      provider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: confirmKey,
    });
    return { chk, sessId, confirmKey, childKey, opId, paymentId: paid.value.paymentId };
  }

  const ppRefCase = await seedPayPalConfirmedWithUnresolvedChild("refund");
  const ppVoidCase = await seedPayPalConfirmedWithUnresolvedChild("void");

  const lookupErrorCases = [
    { label: "provider_configuration_unknown_false", result: { ok: false as const, error: { kind: "provider" as const, code: "configuration" as const, unknown: false } } },
    { label: "provider_conflict_unknown_false", result: { ok: false as const, error: { kind: "provider" as const, code: "conflict" as const, unknown: false } } },
    { label: "empty_lookup_null", result: { ok: true as const, value: null } },
  ];

  let ppSecondWriteCount = 0;
  let activeLookupResult: typeof lookupErrorCases[number]["result"] = lookupErrorCases[0].result;
  const realPp = f.makePayPalGateway();
  f.registerGatewayOverride(f.ppMerchant.id, {
    ...realPp,
    async retrievePayment(
      id: string,
      o: Parameters<PaymentGatewayPort["retrievePayment"]>[1],
    ) {
      if (id === ppVoidCase.paymentId) {
        return {
          ok: true as const,
          value: {
            state: "authorized" as const,
            amount: { currency: "CAD", minor: ppVoidCase.chk.totalMinor! },
            sessionId: ppVoidCase.sessId,
            paymentId: id,
            chargeId: null,
            checkoutId: ppVoidCase.chk.id,
          },
        };
      }
      return realPp.retrievePayment(id, o);
    },
    async findOperation() {
      return activeLookupResult;
    },
    async refund() {
      ppSecondWriteCount += 1;
      throw new Error("second PayPal refund must NEVER be called");
    },
    async void() {
      ppSecondWriteCount += 1;
      throw new Error("second PayPal void must NEVER be called");
    },
  } as unknown as PaymentGatewayPort);

  for (const tc of lookupErrorCases) {
    activeLookupResult = tc.result;
    const refRes = await f.requestRecon(f.shopA.orgId, `/${ppRefCase.opId}/resolve`, {
      method: "POST",
      token: f.ownerAKey,
      idempotencyKey: randomUUID(),
      body: JSON.stringify({ resolution: "refund_or_void", reason: `PayPal refund ${tc.label}` }),
    });
    assert.equal(refRes.status, 409, `PayPal refund ${tc.label} must return 409: ${refRes.text}`);

    const voidRes = await f.requestRecon(f.shopA.orgId, `/${ppVoidCase.opId}/resolve`, {
      method: "POST",
      token: f.ownerAKey,
      idempotencyKey: randomUUID(),
      body: JSON.stringify({ resolution: "refund_or_void", reason: `PayPal void ${tc.label}` }),
    });
    assert.equal(voidRes.status, 409, `PayPal void ${tc.label} must return 409: ${voidRes.text}`);
  }
  f.registerGatewayOverride(f.ppMerchant.id, null);
  assert.equal(ppSecondWriteCount, 0, "PayPal lookup errors MUST produce 0 second external writes");
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, reversalOperationKey("recon_refund", ppRefCase.confirmKey, 2)))).length, 0);
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, reversalOperationKey("recon_void", ppVoidCase.confirmKey, 2)))).length, 0);

  // 2. Braintree refund planner: config error (unknown:false), conflict error (unknown:false), empty lookup -> 409 & 0 second writes!
  const btChkId = randomUUID();
  const btCart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }]);
  await f.adminDb.insert(checkouts).values({
    orgId: f.shopA.orgId,
    id: btChkId,
    cartId: btCart.id,
    cartVersion: 1,
    status: "open",
    currency: "CAD",
    subtotalMinor: 2500n,
    totalMinor: 2500n,
    lines: [],
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    expiresAt: new Date(f.now() + 3600_000),
    createdAt: new Date(f.now()),
  });
  const btSess = await f.btGateway.createSession({
    key: `bt-p03-sess-${btChkId}`,
    checkoutId: btChkId,
    snapshotId: btChkId,
    method: "embedded",
    capture: "auto",
    amount: { currency: "CAD", minor: 2500n },
    returnUrl: "https://shop.example/return",
  }, call);
  assert.ok(btSess.ok);
  const btConfKey = `bt-p03-conf-${btChkId}`;
  const btPaid = await f.btGateway.confirm({ key: btConfKey, sessionId: btSess.value.id, token: f.fakeBraintree.nonce("card") }, call);
  assert.ok(btPaid.ok && btPaid.value.paymentId);
  f.fakeBraintree.settle(btPaid.value.paymentId);
  const btChildKey = reversalOperationKey("recon_refund", btConfKey, 1);
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: btChildKey,
    operation: "refund",
    requestDigest: digest([f.btRoute, "refund", btChildKey]),
    state: "unknown",
    remoteId: null,
    nextDueAt: new Date(f.now()),
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const btOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: btConfKey,
  });

  let btSecondWriteCount = 0;
  f.registerGatewayOverride(f.btRoute.merchantAccountId, {
    ...f.btGateway,
    async findOperation() {
      return activeLookupResult;
    },
    async refund() {
      btSecondWriteCount += 1;
      throw new Error("second Braintree refund must NEVER be called");
    },
  } as unknown as PaymentGatewayPort);

  for (const tc of lookupErrorCases) {
    activeLookupResult = tc.result;
    const btRes = await f.requestRecon(f.shopA.orgId, `/${btOpId}/resolve`, {
      method: "POST",
      token: f.ownerAKey,
      idempotencyKey: randomUUID(),
      body: JSON.stringify({ resolution: "refund_or_void", reason: `Braintree refund ${tc.label}` }),
    });
    assert.equal(btRes.status, 409, `Braintree refund ${tc.label} must return 409: ${btRes.text}`);
  }
  f.registerGatewayOverride(f.btRoute.merchantAccountId, null);
  assert.equal(btSecondWriteCount, 0, "Braintree lookup errors MUST produce 0 second external writes");
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, reversalOperationKey("recon_refund", btConfKey, 2)))).length, 0);

  // Positive terminal failure on a Braintree child refund stored as state='confirmed' MUST legitimately advance to _a2
  // and transition attempt 1 to state='refused' atomically without false 409 or ambiguous quarantine.
  await f.adminDb.update(providerOperations).set({
    state: "confirmed",
    remoteId: "bt_failed_refund_1",
  }).where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, btChildKey)));

  let btA2IssuedKey: string | null = null;
  f.registerGatewayOverride(f.btRoute.merchantAccountId, {
    ...f.btGateway,
    async findOperation(key: string) {
      if (key === btChildKey) {
        return { ok: true as const, value: { id: "bt_failed_refund_1", paymentId: btPaid.value.paymentId!, amount: { currency: "CAD", minor: 2500n }, status: "failed" as const } };
      }
      return { ok: true as const, value: null };
    },
    async refund(p: Parameters<PaymentGatewayPort["refund"]>[0]) {
      btA2IssuedKey = p.key;
      return { ok: true as const, value: { id: "bt_succeeded_refund_2", paymentId: p.paymentId, amount: p.amount, status: "succeeded" as const } };
    },
  } as unknown as PaymentGatewayPort);

  const btRetryOk = await f.requestRecon(f.shopA.orgId, `/${btOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Retry after positive Braintree refund failure" }),
  });
  f.registerGatewayOverride(f.btRoute.merchantAccountId, null);
  assert.equal(btRetryOk.status, 200, btRetryOk.text);
  assert.equal(btRetryOk.json?.state, "refused");
  assert.equal(btRetryOk.json?.resolutionStatus, "resolved");
  assert.equal(btRetryOk.json?.resolved, true);
  assert.equal(btA2IssuedKey, reversalOperationKey("recon_refund", btConfKey, 2));
  const [btChildAfter] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, btChildKey)));
  assert.equal(btChildAfter?.state, "refused", "failed prior Braintree reversal attempt must transition to refused atomically");
});

test("PG18: P1-1 beta.10 legacy 8-hex reversal keys block duplicate writes and quarantine ambiguous histories in reconciliation API", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_p11_legacy");
  const addr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };

  async function seedPayPalConfirmed(email: string) {
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], email, addr);
    const html = await (await f.checkoutApp.request(`/checkouts/cn/${cart.token}?key=${cart.key}`)).text();
    const sessId = /data-session-id="([^"]+)"/.exec(html)![1];
    const [chk] = await f.adminDb.select().from(checkouts)
      .where(and(eq(checkouts.orgId, f.shopA.orgId), eq(checkouts.providerSessionId, sessId)));
    f.fakePayPal.approve(sessId);
    const confirmKey = `paypal_confirm_${chk.id}`;
    const paid = await f.makePayPalGateway().confirm({ key: confirmKey, sessionId: sessId, token: sessId }, call);
    assert.ok(paid.ok && paid.value.paymentId);
    const opId = encodeOperationId({
      kind: "op",
      provider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: confirmKey,
    });
    return { chk, sessId, confirmKey, opId, captureId: paid.value.paymentId };
  }

  // 1. Failed base + pending legacy 8-hex retry -> refund_or_void recognizes legacy key, returns reconciling/provider_pending, 0 new writes!
  const pendCase = await seedPayPalConfirmed("p11-pend@example.org");
  const t1 = new Date(f.now() - 20_000);
  const t2 = new Date(f.now() - 10_000);
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: `recon_refund_${pendCase.confirmKey}`,
    operation: "refund",
    requestDigest: paypalOperationDigest(f.ppRoute, "refund", `recon_refund_${pendCase.confirmKey}`, { paymentId: pendCase.captureId }),
    state: "refused",
    lastErrorCode: "paypal_refund_failed",
    createdAt: t1,
    updatedAt: t1,
  });
  const legacyPendKey = `recon_refund_${pendCase.confirmKey}_019c1234`;
  f.fakePayPal.nextRefundStatus = "PENDING";
  const legacyPendRef = await f.makePayPalGateway().refund({
    key: legacyPendKey,
    paymentId: pendCase.captureId,
    amount: { currency: "CAD", minor: pendCase.chk.totalMinor! },
  }, call);
  assert.ok(legacyPendRef.ok && legacyPendRef.value.status === "pending");
  const refundsBeforePend = f.fakePayPal.refunds.size;

  const pendResolve = await f.requestRecon(f.shopA.orgId, `/${pendCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Retry on beta.10 pending legacy key" }),
  });
  assert.equal(pendResolve.status, 200, pendResolve.text);
  assert.equal(pendResolve.json?.state, "reconciling");
  assert.equal(pendResolve.json?.resolutionStatus, "provider_pending");
  assert.equal(pendResolve.json?.resolved, false);
  assert.equal(pendResolve.json?.providerStatus, "pending");
  assert.ok(typeof pendResolve.json?.nextDueAt === "string");
  assert.equal(f.fakePayPal.refunds.size, refundsBeforePend, "pending beta.10 legacy retry MUST block any new refund write");

  // 2. Failed base + ambiguous dual non-refused legacy 8-hex retries -> quarantined into needs_manual_resolution with 0 new writes!
  const ambCase = await seedPayPalConfirmed("p11-amb@example.org");
  await f.adminDb.insert(providerOperations).values([
    {
      orgId: f.shopA.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: `recon_refund_${ambCase.confirmKey}`,
      operation: "refund",
      requestDigest: paypalOperationDigest(f.ppRoute, "refund", `recon_refund_${ambCase.confirmKey}`, { paymentId: ambCase.captureId }),
      state: "refused",
      lastErrorCode: "paypal_refund_failed",
      createdAt: t1,
      updatedAt: t1,
    },
    {
      orgId: f.shopA.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: `recon_refund_${ambCase.confirmKey}_019c5555`,
      operation: "refund",
      requestDigest: paypalOperationDigest(f.ppRoute, "refund", `recon_refund_${ambCase.confirmKey}_019c5555`, { paymentId: ambCase.captureId }),
      state: "unknown",
      createdAt: t2,
      updatedAt: t2,
    },
    {
      orgId: f.shopA.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: `recon_refund_${ambCase.confirmKey}_019c6666`,
      operation: "refund",
      requestDigest: paypalOperationDigest(f.ppRoute, "refund", `recon_refund_${ambCase.confirmKey}_019c6666`, { paymentId: ambCase.captureId }),
      state: "unknown",
      createdAt: new Date(t2.getTime() + 1_000),
      updatedAt: new Date(t2.getTime() + 1_000),
    },
  ]);
  const refundsBeforeAmb = f.fakePayPal.refunds.size;
  const ambResolve = await f.requestRecon(f.shopA.orgId, `/${ambCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Retry on ambiguous beta.10 legacy history" }),
  });
  assert.equal(ambResolve.status, 409, ambResolve.text);
  assert.equal(f.fakePayPal.refunds.size, refundsBeforeAmb, "ambiguous beta.10 legacy history MUST issue 0 new refunds");
  const [ambParentAfter] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, ambCase.confirmKey));
  assert.equal(ambParentAfter.state, "unknown");
  assert.equal(ambParentAfter.lastErrorCode, PAYPAL_AMBIGUOUS_REFUND_ERROR);
  assert.equal(ambParentAfter.nextDueAt, null);
  const queueAfterAmb = (await f.requestRecon(f.shopA.orgId, "?provider=paypal", { method: "GET", token: f.ownerAKey })).json as unknown as ReconciliationListResponse;
  assert.equal(queueAfterAmb.items.find(i => i.operationId === ambCase.opId)?.state, "needs_manual_resolution");
});

test("PG18: P1-2 bind_candidate, confirm, and refund_or_void return honest authoritative resolutionStatus/resolved/providerStatus/nextDueAt wire contract", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_p12_wire_contract");

  const tokRes = await f.fakePayPal.fetch("https://api-m.sandbox.paypal.com/v1/oauth2/token", {
    method: "POST",
    headers: { authorization: "Basic " + Buffer.from("platform:test-only").toString("base64"), "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const ppToken = (await tokRes.json() as { access_token: string }).access_token;
  const ppAssertion = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") + "."
    + Buffer.from(JSON.stringify({ iss: "platform", payer_id: "PP_RECON_SELLER" })).toString("base64url") + ".";

  async function seedAmbiguousPayPalBind(refundStatus: "PENDING" | "FAILED" | "COMPLETED") {
    const order = await f.placePayPalOrder(2500n);
    const opKey = randomUUID();
    await f.adminDb.insert(refunds).values({
      orgId: f.shopA.orgId,
      id: opKey,
      orderId: order.orderId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      providerPaymentId: order.paymentId,
      status: "pending",
      amountMinor: 500n,
      createdAt: new Date(f.now()),
    });
    f.fakePayPal.fault("503", /\/refund$/);
    assert.equal((await f.makePayPalGateway().refund({ key: opKey, paymentId: order.captureId, amount: { currency: "CAD", minor: 500n } }, call)).ok, false);
    f.fakePayPal.nextRefundStatus = refundStatus;
    const extRes = await f.fakePayPal.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${order.captureId}/refund`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ppToken}`,
        "paypal-auth-assertion": ppAssertion,
        "paypal-request-id": "pp-p12-cand-" + randomUUID(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ amount: { currency_code: "CAD", value: "5.00" } }),
    });
    assert.equal(extRes.status, 201);
    const cand = await extRes.json() as { id: string };
    await pollPayPalOperations(f.appDb, f.makePayPalGateway(), new Date(f.now() + 1_000));
    const opId = encodeOperationId({
      kind: "op",
      provider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: opKey,
    });
    return { order, opKey, opId, candidateId: cand.id };
  }

  // 1. bind_candidate on PENDING refund -> state=reconciling, resolutionStatus=ownership_bound_pending, resolved=false, nextDueAt!=null
  const ppPendingBind = await seedAmbiguousPayPalBind("PENDING");
  const bindPendingRes = await f.requestRecon(f.shopA.orgId, `/${ppPendingBind.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: ppPendingBind.candidateId,
      reason: "Bind pending PayPal refund candidate",
    }),
  });
  assert.equal(bindPendingRes.status, 200, bindPendingRes.text);
  assert.equal(bindPendingRes.json?.ok, true);
  assert.equal(bindPendingRes.json?.operationId, ppPendingBind.opId);
  assert.equal(bindPendingRes.json?.resolution, "bind_candidate");
  assert.equal(bindPendingRes.json?.state, "reconciling");
  assert.equal(bindPendingRes.json?.resolutionStatus, "ownership_bound_pending");
  assert.equal(bindPendingRes.json?.resolved, false);
  assert.equal(bindPendingRes.json?.providerStatus, "pending");
  assert.ok(typeof bindPendingRes.json?.nextDueAt === "string");

  // 2. bind_candidate on FAILED refund -> state=needs_manual_resolution, resolutionStatus=provider_failed, resolved=false, providerStatus=failed
  const ppFailedBind = await seedAmbiguousPayPalBind("FAILED");
  const bindFailedRes = await f.requestRecon(f.shopA.orgId, `/${ppFailedBind.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: ppFailedBind.candidateId,
      reason: "Bind failed PayPal refund candidate",
    }),
  });
  assert.equal(bindFailedRes.status, 200, bindFailedRes.text);
  assert.equal(bindFailedRes.json?.ok, true);
  assert.equal(bindFailedRes.json?.state, "needs_manual_resolution");
  assert.equal(bindFailedRes.json?.resolutionStatus, "provider_failed");
  assert.equal(bindFailedRes.json?.resolved, false);
  assert.equal(bindFailedRes.json?.providerStatus, "failed");
  assert.equal(bindFailedRes.json?.nextDueAt, null);

  // 3. bind_candidate on COMPLETED refund -> state=confirmed, resolutionStatus=resolved, resolved=true, providerStatus=succeeded, nextDueAt=null
  const ppOkBind = await seedAmbiguousPayPalBind("COMPLETED");
  const bindOkRes = await f.requestRecon(f.shopA.orgId, `/${ppOkBind.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: ppOkBind.candidateId,
      reason: "Bind completed PayPal refund candidate",
    }),
  });
  assert.equal(bindOkRes.status, 200, bindOkRes.text);
  assert.equal(bindOkRes.json?.ok, true);
  assert.equal(bindOkRes.json?.state, "confirmed");
  assert.equal(bindOkRes.json?.resolutionStatus, "resolved");
  assert.equal(bindOkRes.json?.resolved, true);
  assert.equal(bindOkRes.json?.providerStatus, "succeeded");
  assert.equal(bindOkRes.json?.nextDueAt, null);

  // 4. Braintree bind_candidate on unsettled (pending) refund -> ownership_bound_pending, resolved=false, nextDueAt!=null
  const btOrder = await f.placeBraintreeOrder(2500n);
  const btPendKey = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: btPendKey,
    orderId: btOrder.orderId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    providerPaymentId: btOrder.paymentId,
    status: "pending",
    amountMinor: 500n,
    createdAt: new Date(f.now()),
  });
  f.fakeBraintree.timeoutNext = true;
  assert.equal((await f.btGateway.refund({ key: btPendKey, paymentId: btOrder.paymentId, amount: { currency: "CAD", minor: 500n } }, call)).ok, false);
  const btPendingExt = (await f.fakeBraintree.transaction.refund(btOrder.paymentId, "5.00")).transaction!;
  btPendingExt.orderId = btOrder.tx.orderId;
  await pollBraintreeTransactions(f.appDb, f.btGateway, f.shopA.orgId, new Date(f.now() + 60_000));
  const btPendOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: btPendKey,
  });
  const btBindPending = await f.requestRecon(f.shopA.orgId, `/${btPendOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: btPendingExt.id,
      reason: "Bind unsettled Braintree refund candidate",
    }),
  });
  assert.equal(btBindPending.status, 200, btBindPending.text);
  assert.equal(btBindPending.json?.state, "reconciling");
  assert.equal(btBindPending.json?.resolutionStatus, "ownership_bound_pending");
  assert.equal(btBindPending.json?.resolved, false);
  assert.equal(btBindPending.json?.providerStatus, "pending");
  assert.ok(typeof btBindPending.json?.nextDueAt === "string");

  // 5. Braintree bind_candidate on settlement_declined (failed) refund -> needs_manual_resolution, provider_failed, resolved=false
  const btFailKey = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: btFailKey,
    orderId: btOrder.orderId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    providerPaymentId: btOrder.paymentId,
    status: "pending",
    amountMinor: 400n,
    createdAt: new Date(f.now()),
  });
  f.fakeBraintree.timeoutNext = true;
  assert.equal((await f.btGateway.refund({ key: btFailKey, paymentId: btOrder.paymentId, amount: { currency: "CAD", minor: 400n } }, call)).ok, false);
  const btFailedExt = (await f.fakeBraintree.transaction.refund(btOrder.paymentId, "4.00")).transaction!;
  btFailedExt.orderId = btOrder.tx.orderId;
  f.fakeBraintree.transactions.get(btFailedExt.id)!.status = "settlement_declined";
  await pollBraintreeTransactions(f.appDb, f.btGateway, f.shopA.orgId, new Date(f.now() + 60_000));
  const btFailOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: btFailKey,
  });
  const btBindFailed = await f.requestRecon(f.shopA.orgId, `/${btFailOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: btFailedExt.id,
      reason: "Bind settlement_declined Braintree refund candidate",
    }),
  });
  assert.equal(btBindFailed.status, 200, btBindFailed.text);
  assert.equal(btBindFailed.json?.state, "needs_manual_resolution");
  assert.equal(btBindFailed.json?.resolutionStatus, "provider_failed");
  assert.equal(btBindFailed.json?.resolved, false);
  assert.equal(btBindFailed.json?.providerStatus, "failed");
  assert.equal(btBindFailed.json?.nextDueAt, null);
});

test("PG18: H1, M1, L3 & L4 timed-out reversal attempt 1 failing unlocks _a2 without 409 wedge, sibling prefixes op_1/op_10 never collide, claim rows never wake pollers, void timeout uses distinct code, and orphan claim parses real attempt", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_h1_m1_l3_l4");
  const addr = { country: "Canada", province: "Ontario", address1: "1 Main St", city: "Toronto", zip: "M5V 1A1", firstName: "Sam", lastName: "Buyer" };

  async function seedPayPalConfirmedWithKey(email: string, customConfirmKey?: string) {
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], email, addr);
    const html = await (await f.checkoutApp.request(`/checkouts/cn/${cart.token}?key=${cart.key}`)).text();
    const sessId = /data-session-id="([^"]+)"/.exec(html)![1];
    const [chk] = await f.adminDb.select().from(checkouts)
      .where(and(eq(checkouts.orgId, f.shopA.orgId), eq(checkouts.providerSessionId, sessId)));
    assert.ok(chk);
    f.fakePayPal.approve(sessId);
    const defaultKey = `paypal_confirm_${chk.id}`;
    const confirmKey = customConfirmKey ?? defaultKey;
    const paid = await f.makePayPalGateway().confirm({ key: confirmKey, sessionId: sessId, token: sessId }, call);
    assert.ok(paid.ok && paid.value.paymentId);
    const opId = encodeOperationId({
      kind: "op",
      provider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: confirmKey,
    });
    return { chk, sessId, confirmKey, opId, captureId: paid.value.paymentId };
  }

  // H1(a): Attempt 1 times out -> claim becomes unknown -> attempt 1 fails at provider -> attempt 2 (_a2) succeeds instead of wedging with 409!
  const wedgeCase = await seedPayPalConfirmedWithKey("h1-wedge@example.org");
  const a1Key = reversalOperationKey("recon_refund", wedgeCase.confirmKey, 1);
  const a2Key = reversalOperationKey("recon_refund", wedgeCase.confirmKey, 2);
  const a1ClaimKey = reversalClaimKey(a1Key);
  const a2ClaimKey = reversalClaimKey(a2Key);
  const realPp = f.makePayPalGateway();

  let a1FailedAtProvider = false;
  let issuedKeys: string[] = [];
  f.registerGatewayOverride(f.ppMerchant.id, {
    ...realPp,
    async refund(
      p: Parameters<PaymentGatewayPort["refund"]>[0],
      o: Parameters<PaymentGatewayPort["refund"]>[1],
    ) {
      issuedKeys.push(p.key);
      if (p.key === a1Key) {
        // Persist child attempt row in unknown state, then time out!
        await f.adminDb.insert(providerOperations).values({
          orgId: f.shopA.orgId,
          paymentProvider: "paypal",
          providerAccountId: f.ppRoute.accountId,
          merchantAccountId: f.ppRoute.merchantAccountId,
          operationKey: a1Key,
          operation: "refund",
          requestDigest: paypalOperationDigest(f.ppRoute, "refund", a1Key, {
            paymentId: p.paymentId,
            amount: { currency: p.amount.currency, minor: String(p.amount.minor) },
          }),
          state: "unknown",
          remoteId: null,
          nextDueAt: new Date(f.now()),
          createdAt: new Date(f.now()),
          updatedAt: new Date(f.now()),
        }).onConflictDoNothing();
        return { ok: false as const, error: { kind: "retryable" as const, code: "timeout" as const, outcome: "unknown" as const } };
      }
      return realPp.refund(p, o);
    },
    async findOperation(key: string, o: Parameters<PaymentGatewayPort["findOperation"]>[1]) {
      if (key === a1Key && a1FailedAtProvider) {
        return {
          ok: true as const,
          value: {
            id: "PP_A1_FAILED",
            paymentId: wedgeCase.captureId,
            amount: { currency: "CAD", minor: wedgeCase.chk.totalMinor! },
            status: "failed" as const,
          },
        };
      }
      return realPp.findOperation(key, o);
    },
  } as unknown as PaymentGatewayPort);

  const a1TimeoutRes = await f.requestRecon(f.shopA.orgId, `/${wedgeCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Attempt 1 timeout" }),
  });
  assert.equal(a1TimeoutRes.status, 502, a1TimeoutRes.text);
  const [a1ClaimUnknown] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, a1ClaimKey)));
  assert.equal(a1ClaimUnknown.state, "unknown");
  assert.equal(a1ClaimUnknown.operation, REVERSAL_CLAIM_OPERATION);
  assert.ok(a1ClaimUnknown.nextDueAt !== null);

  // M1: Claim row with nextDueAt <= now MUST NEVER wake pollPayPalOperations (claim stays untouched with lastErrorCode === null).
  let claimPolledByPayPal = false;
  await pollPayPalOperations(f.appDb, {
    ...realPp,
    async findOperation(key: string, o: Parameters<PaymentGatewayPort["findOperation"]>[1]) {
      if (key === a1ClaimKey) claimPolledByPayPal = true;
      return realPp.findOperation(key, o);
    },
  } as unknown as PaymentGatewayPort, new Date(Date.now() + 60_000));
  assert.equal(claimPolledByPayPal, false, "M1: pollPayPalOperations must NEVER poll REVERSAL_CLAIM_OPERATION rows");
  const [a1ClaimAfterPoll] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, a1ClaimKey)));
  assert.equal(a1ClaimAfterPoll.lastErrorCode, null, "M1: pollPayPalOperations must NEVER rewrite claim lastErrorCode");

  // M1 (gateway-replay): Claim row on NMI/Authorize.Net route MUST NEVER wake pollGatewayOperations.
  const [nmiAccount] = await f.adminDb.insert(paymentAccounts).values({
    orgId: f.shopA.orgId,
    id: randomUUIDv7(),
    paymentProvider: "nmi",
    merchantRef: "nmi_m1_acct",
    authMode: "byok",
    live: false,
    accepting: true,
    chargesEnabled: true,
  }).returning();
  const nmiMerchant = await withOrg(f.shopA.orgId, () => registerMerchantAccount(f.adminDb, f.shopA.orgId, {
    providerAccountId: nmiAccount.id,
    externalRef: "nmi_m1_merch",
    currency: "CAD",
    isDefault: false,
  }));
  const nmiClaimKey = reversalClaimKey("recon_refund_nmi_op_1");
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "nmi",
    providerAccountId: nmiAccount.id,
    merchantAccountId: nmiMerchant.id,
    operationKey: nmiClaimKey,
    operation: REVERSAL_CLAIM_OPERATION,
    requestDigest: digest(["nmi", "claim", nmiClaimKey]),
    state: "unknown",
    nextDueAt: new Date(f.now() - 10_000),
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  let nmiClaimPolled = false;
  await pollGatewayOperations(f.appDb, {
    route: { orgId: f.shopA.orgId, paymentProvider: "nmi", accountId: nmiAccount.id, merchantAccountId: nmiMerchant.id, live: false },
    async findOperation(key: string) {
      if (key === nmiClaimKey) nmiClaimPolled = true;
      return { ok: true as const, value: null };
    },
  } as unknown as PaymentGatewayPort, new Date(Date.now() + 60_000), () => false);
  assert.equal(nmiClaimPolled, false, "M1: pollGatewayOperations must NEVER poll REVERSAL_CLAIM_OPERATION rows");

  // Now attempt 1 fails at provider -> retry refund_or_void MUST retire attempt 1 & its claim atomically and succeed with _a2!
  a1FailedAtProvider = true;
  const a2OkRes = await f.requestRecon(f.shopA.orgId, `/${wedgeCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Attempt 2 after attempt 1 timeout failed" }),
  });
  f.registerGatewayOverride(f.ppMerchant.id, null);
  assert.equal(a2OkRes.status, 200, a2OkRes.text);
  assert.equal(a2OkRes.json?.state, "refused");
  assert.equal(a2OkRes.json?.resolutionStatus, "resolved");
  assert.equal(a2OkRes.json?.resolved, true);
  assert.deepEqual(issuedKeys, [a1Key, a2Key]);

  const [a1ChildAfter] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, a1Key)));
  const [a1ClaimAfter] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, a1ClaimKey)));
  const [a2ClaimAfter] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, a2ClaimKey)));
  assert.equal(a1ChildAfter.state, "refused");
  assert.equal(a1ChildAfter.nextDueAt, null);
  assert.equal(a1ClaimAfter.state, "refused", "H1: attempt 1 claim MUST be atomically marked refused when retiring priorFailedKey");
  assert.equal(a1ClaimAfter.nextDueAt, null);
  assert.equal(a2ClaimAfter.state, "confirmed");
  assert.equal(a2ClaimAfter.nextDueAt, null);

  // H1(b): Sibling op key prefix (op_1 vs op_10 and op_1_other) NEVER collides on recon_claim_*!
  const siblingCase = await seedPayPalConfirmedWithKey("h1-sibling@example.org", "op_1");
  const futureLease = new Date(Date.now() + 300_000);
  await f.adminDb.insert(providerOperations).values([
    {
      orgId: f.shopA.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: reversalClaimKey(reversalOperationKey("recon_refund", "op_10", 1)),
      operation: REVERSAL_CLAIM_OPERATION,
      requestDigest: digest(["sibling", "op_10"]),
      state: "sent",
      leaseUntil: futureLease,
      nextDueAt: new Date(f.now()),
      createdAt: new Date(f.now()),
      updatedAt: new Date(f.now()),
    },
    {
      orgId: f.shopA.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: reversalClaimKey(reversalOperationKey("recon_refund", "op_1_other", 1)),
      operation: REVERSAL_CLAIM_OPERATION,
      requestDigest: digest(["sibling", "op_1_other"]),
      state: "sent",
      leaseUntil: futureLease,
      nextDueAt: new Date(f.now()),
      createdAt: new Date(f.now()),
      updatedAt: new Date(f.now()),
    },
  ]);
  const siblingRes = await f.requestRecon(f.shopA.orgId, `/${siblingCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "op_1 must never collide with op_10 or op_1_other claims" }),
  });
  assert.equal(siblingRes.status, 200, siblingRes.text);
  assert.equal(siblingRes.json?.resolved, true);

  // L3: Void reversal timeout sets RECONCILED_VOID_PENDING_ERROR (not RECONCILED_REFUND_PENDING_ERROR) and poller settles recon_void_* + retires claim!
  const voidCase = await seedPayPalConfirmedWithKey("l3-void@example.org");
  const voidKey = reversalOperationKey("recon_void", voidCase.confirmKey, 1);
  const voidClaimKey = reversalClaimKey(voidKey);
  let voidedAtProvider = false;
  f.registerGatewayOverride(f.ppMerchant.id, {
    ...realPp,
    async retrievePayment(id: string) {
      return {
        ok: true as const,
        value: {
          state: voidedAtProvider ? ("voided" as const) : ("authorized" as const),
          amount: { currency: "CAD", minor: voidCase.chk.totalMinor! },
          sessionId: voidCase.sessId,
          paymentId: id,
          chargeId: null,
          checkoutId: voidCase.chk.id,
        },
      };
    },
    async void() {
      return { ok: false as const, error: { kind: "retryable" as const, code: "timeout" as const, outcome: "unknown" as const } };
    },
  } as unknown as PaymentGatewayPort);
  const voidTimeoutRes = await f.requestRecon(f.shopA.orgId, `/${voidCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Void timeout L3 test" }),
  });
  f.registerGatewayOverride(f.ppMerchant.id, null);
  assert.equal(voidTimeoutRes.status, 502, voidTimeoutRes.text);
  const [voidParentPending] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, voidCase.confirmKey)));
  assert.equal(voidParentPending.lastErrorCode, RECONCILED_VOID_PENDING_ERROR, "L3: void timeout must use RECONCILED_VOID_PENDING_ERROR");
  assert.notEqual(voidParentPending.lastErrorCode, RECONCILED_REFUND_PENDING_ERROR);
  // Once PayPal shows authorization voided, poller settles parent & retires recon_claim_recon_void_*!
  voidedAtProvider = true;
  const ppForVoidPoll = f.makePayPalGateway();
  await f.adminDb.update(providerOperations).set({ nextDueAt: new Date(f.now() - 10_000) })
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, voidCase.confirmKey)));
  const voidCapture = f.fakePayPal.captures.get(voidCase.captureId);
  if (voidCapture) voidCapture.status = "VOIDED";
  await pollPayPalOperations(f.appDb, ppForVoidPoll, new Date(Date.now() + 60_000));
  const [voidParentDone] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, voidCase.confirmKey)));
  const [voidClaimDone] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, voidClaimKey)));
  assert.equal(voidParentDone.state, "refused");
  assert.equal(voidParentDone.lastErrorCode, "reconciled_voided");
  assert.equal(voidClaimDone.state, "confirmed");
  assert.equal(voidClaimDone.nextDueAt, null);

  // L4: Orphan claim for _a2 resolves with parsed attempt number 2 (not hardcoded 1)!
  const orphanCase = await seedPayPalConfirmedWithKey("l4-orphan@example.org");
  const orphanA1 = reversalOperationKey("recon_refund", orphanCase.confirmKey, 1);
  const orphanA2 = reversalOperationKey("recon_refund", orphanCase.confirmKey, 2);
  await f.adminDb.insert(providerOperations).values([
    {
      orgId: f.shopA.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: orphanA1,
      operation: "refund",
      requestDigest: digest(["l4", orphanA1]),
      state: "refused",
      lastErrorCode: "reconciled_failed",
      createdAt: new Date(f.now() - 20_000),
      updatedAt: new Date(f.now() - 20_000),
    },
    {
      orgId: f.shopA.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: reversalClaimKey(orphanA2),
      operation: REVERSAL_CLAIM_OPERATION,
      requestDigest: digest(["l4", "claim", orphanA2]),
      state: "unknown",
      remoteId: orphanCase.captureId,
      nextDueAt: new Date(f.now()),
      createdAt: new Date(f.now() - 10_000),
      updatedAt: new Date(f.now() - 10_000),
    },
  ]);
  f.registerGatewayOverride(f.ppMerchant.id, {
    ...realPp,
    async findOperation(key: string) {
      if (key === orphanA2) {
        return {
          ok: true as const,
          value: {
            id: "PP_ORPHAN_A2_OK",
            paymentId: orphanCase.captureId,
            amount: { currency: "CAD", minor: orphanCase.chk.totalMinor! },
            status: "succeeded" as const,
          },
        };
      }
      return { ok: true as const, value: null };
    },
  } as unknown as PaymentGatewayPort);
  const orphanIdemKey = randomUUID();
  const orphanRes = await f.requestRecon(f.shopA.orgId, `/${orphanCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: orphanIdemKey,
    body: JSON.stringify({ resolution: "refund_or_void", reason: "Resolve orphan _a2 claim" }),
  });
  f.registerGatewayOverride(f.ppMerchant.id, null);
  assert.equal(orphanRes.status, 200, orphanRes.text);
  assert.equal(orphanRes.json?.providerReferenceId, "PP_ORPHAN_A2_OK");
  const allAuditSnaps = await f.adminDb.select().from(paymentSnapshots).where(eq(paymentSnapshots.orgId, f.shopA.orgId));
  const orphanAudit = allAuditSnaps.find((s) => (s.money as Record<string, unknown>)?.providerReferenceId === "PP_ORPHAN_A2_OK");
  assert.equal((orphanAudit?.money as Record<string, unknown>)?.reversalAttempt, 2, "L4: orphan _a2 claim MUST record parsed attempt number 2");
});

test("PG18: H4 & M3 reject cross-refund mark_failed reuse (two $20 refunds on $100 capture) and require ownership + DB uniqueness on unbound confirm", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_h4_m3");

  // H4 (PayPal): One $100 capture, two $20 partial refunds: Refund 1 failed as RF_FAIL, Refund 2 timed out (remoteId = null).
  // Calling mark_failed on Refund 2 with RF_FAIL MUST be rejected (409)!
  const ppOrder = await f.placePayPalOrder(10_000n);
  const ppRef1Key = randomUUID();
  const ppRef2Key = randomUUID();
  f.fakePayPal.nextRefundStatus = "FAILED";
  const ppRef1Res = await f.makePayPalGateway().refund({
    key: ppRef1Key,
    paymentId: ppOrder.captureId,
    amount: { currency: "CAD", minor: 2_000n },
  }, call);
  assert.ok(ppRef1Res.ok && ppRef1Res.value.status === "failed");
  const rfFailId = ppRef1Res.value.id;

  await f.adminDb.insert(refunds).values([
    {
      orgId: f.shopA.orgId,
      id: ppRef1Key,
      orderId: ppOrder.orderId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      providerPaymentId: ppOrder.paymentId,
      providerRefundId: rfFailId,
      status: "failed",
      amountMinor: 2_000n,
      createdAt: new Date(f.now() - 5_000),
    },
    {
      orgId: f.shopA.orgId,
      id: ppRef2Key,
      orderId: ppOrder.orderId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      providerPaymentId: ppOrder.paymentId,
      providerRefundId: null,
      status: "pending",
      amountMinor: 2_000n,
      createdAt: new Date(f.now()),
    },
  ]);

  const ppRef2Digest = paypalOperationDigest(f.ppRoute, "refund", ppRef2Key, {
    paymentId: ppOrder.captureId,
    amount: { currency: "CAD", minor: "2000" },
  });
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.shopA.orgId,
    id: paypalRequestSnapshotId(ppRef2Digest),
    money: {
      operation: "refund",
      paymentId: ppOrder.captureId,
      amount: { currency: "CAD", minor: "2000" },
      customId: paypalRefundAttemptCustomId(ppRef2Key, 1),
    },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: new Date(f.now()),
  });
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ppRef2Key,
    operation: "refund",
    requestDigest: ppRef2Digest,
    state: "unknown",
    remoteId: null,
    nextDueAt: new Date(f.now() + 60_000),
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const ppRef2OpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ppRef2Key,
  });

  // Attempt to reuse Refund 1's RF_FAIL to mark Refund 2 failed -> MUST be 409!
  const crossFailRes = await f.requestRecon(f.shopA.orgId, `/${ppRef2OpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "mark_failed",
      providerReferenceId: rfFailId,
      reason: "Operator mistyped Refund 1 RF_FAIL onto Refund 2",
    }),
  });
  assert.equal(crossFailRes.status, 409, crossFailRes.text);
  const [ppRef2RowAfter] = await f.adminDb.select().from(refunds).where(eq(refunds.id, ppRef2Key));
  const [ppRef2OpAfter] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, ppRef2Key));
  assert.equal(ppRef2RowAfter.status, "pending", "H4: Refund 2 MUST remain pending");
  assert.equal(ppRef2RowAfter.providerRefundId, null);
  assert.equal(ppRef2OpAfter.state, "unknown");
  assert.equal(ppRef2OpAfter.remoteId, null);

  // Even if Refund 1's DB rows hadn't stored RF_FAIL yet, RF_FAIL carries Refund 1's custom_id -> STILL rejected (409)!
  await f.adminDb.update(providerOperations).set({ remoteId: null })
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, ppRef1Key)));
  await f.adminDb.update(refunds).set({ providerRefundId: null })
    .where(and(eq(refunds.orgId, f.shopA.orgId), eq(refunds.id, ppRef1Key)));
  const crossTagRes = await f.requestRecon(f.shopA.orgId, `/${ppRef2OpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "mark_failed",
      providerReferenceId: rfFailId,
      reason: "RF_FAIL tagged with Refund 1 custom_id must still be rejected on Refund 2",
    }),
  });
  assert.equal(crossTagRes.status, 409, crossTagRes.text);

  // Restore Refund 1 binding and create Refund 2's own correlated failed PayPal refund -> mark_failed succeeds AND persists remoteId & providerRefundId!
  await f.adminDb.update(providerOperations).set({ remoteId: rfFailId })
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, ppRef1Key)));
  await f.adminDb.update(refunds).set({ providerRefundId: rfFailId })
    .where(and(eq(refunds.orgId, f.shopA.orgId), eq(refunds.id, ppRef1Key)));
  const tokRes = await f.fakePayPal.fetch("https://api-m.sandbox.paypal.com/v1/oauth2/token", {
    method: "POST",
    headers: { authorization: "Basic " + Buffer.from("platform:test-only").toString("base64"), "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const ppToken = (await tokRes.json() as { access_token: string }).access_token;
  const ppAssertion = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") + "."
    + Buffer.from(JSON.stringify({ iss: "platform", payer_id: "PP_RECON_SELLER" })).toString("base64url") + ".";
  f.fakePayPal.nextRefundStatus = "FAILED";
  const ownFailRes = await f.fakePayPal.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${ppOrder.captureId}/refund`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ppToken}`,
      "paypal-auth-assertion": ppAssertion,
      "paypal-request-id": "pp-h4-own-fail-" + randomUUID(),
      "content-type": "application/json",
    },
    body: JSON.stringify({ amount: { currency_code: "CAD", value: "20.00" }, custom_id: paypalRefundAttemptCustomId(ppRef2Key, 1) }),
  });
  assert.equal(ownFailRes.status, 201);
  const ownFailId = (await ownFailRes.json() as { id: string }).id;
  const ownMarkFail = await f.requestRecon(f.shopA.orgId, `/${ppRef2OpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "mark_failed",
      providerReferenceId: ownFailId,
      reason: "Refund 2 own correlated failure",
    }),
  });
  assert.equal(ownMarkFail.status, 200, ownMarkFail.text);
  const [ppRef2BoundRow] = await f.adminDb.select().from(refunds).where(eq(refunds.id, ppRef2Key));
  const [ppRef2BoundOp] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, ppRef2Key));
  assert.equal(ppRef2BoundRow.status, "failed");
  assert.equal(ppRef2BoundRow.providerRefundId, ownFailId, "H4: mark_failed must persist providerRefundId when bound");
  assert.equal(ppRef2BoundOp.state, "refused");
  assert.equal(ppRef2BoundOp.remoteId, ownFailId, "H4: mark_failed must persist remoteId when bound");

  // M3 (PayPal refund confirm): Refund 3 succeeded as RF_OK, Refund 4 timed out (remoteId = null) -> confirm Refund 4 with RF_OK MUST be rejected (409)!
  const ppRef3Key = randomUUID();
  const ppRef4Key = randomUUID();
  f.fakePayPal.nextRefundStatus = "COMPLETED";
  const ppRef3Ok = await f.makePayPalGateway().refund({
    key: ppRef3Key,
    paymentId: ppOrder.captureId,
    amount: { currency: "CAD", minor: 2_000n },
  }, call);
  assert.ok(ppRef3Ok.ok && ppRef3Ok.value.status === "succeeded");
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: ppRef4Key,
    orderId: ppOrder.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrder.paymentId,
    providerRefundId: null,
    status: "pending",
    amountMinor: 2_000n,
    createdAt: new Date(f.now()),
  });
  const ppRef4Digest = paypalOperationDigest(f.ppRoute, "refund", ppRef4Key, {
    paymentId: ppOrder.captureId,
    amount: { currency: "CAD", minor: "2000" },
  });
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.shopA.orgId,
    id: paypalRequestSnapshotId(ppRef4Digest),
    money: {
      operation: "refund",
      paymentId: ppOrder.captureId,
      amount: { currency: "CAD", minor: "2000" },
      customId: paypalRefundAttemptCustomId(ppRef4Key, 1),
    },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: new Date(f.now()),
  });
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ppRef4Key,
    operation: "refund",
    requestDigest: ppRef4Digest,
    state: "unknown",
    remoteId: null,
    nextDueAt: new Date(f.now() + 60_000),
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const ppRef4OpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ppRef4Key,
  });
  const crossConfirmPp = await f.requestRecon(f.shopA.orgId, `/${ppRef4OpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "confirm",
      providerReferenceId: ppRef3Ok.value.id,
      reason: "Cross-refund confirm attempt on PayPal",
    }),
  });
  assert.equal(crossConfirmPp.status, 409, crossConfirmPp.text);

  // M3 (generic confirm): Unbound Stripe confirm op MUST reject cross-checkout payment reference (409)!
  const chkA = randomUUID();
  const chkB = randomUUID();
  const cartA = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }]);
  await f.adminDb.insert(checkouts).values({
    orgId: f.shopA.orgId,
    id: chkA,
    cartId: cartA.id,
    cartVersion: 1,
    status: "open",
    currency: "CAD",
    subtotalMinor: 2500n,
    totalMinor: 2500n,
    lines: [],
    paymentProvider: "stripe",
    providerAccountId: f.stripeAccount.id,
    merchantAccountId: f.stripeMerchant.id,
    providerSessionId: "cs_m3_a",
    expiresAt: new Date(f.now() + 3600_000),
    createdAt: new Date(f.now()),
  });
  const m3ConfirmKey = `stripe_m3_conf_${chkA}`;
  const m3Digest = digest(["stripe", "confirm", m3ConfirmKey]);
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.shopA.orgId,
    id: m3Digest.slice(0, 32),
    money: { checkoutId: chkA, sessionId: "cs_m3_a", minor: "2500", currency: "CAD" },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: new Date(f.now()),
  });
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "stripe",
    providerAccountId: f.stripeAccount.id,
    merchantAccountId: f.stripeMerchant.id,
    operationKey: m3ConfirmKey,
    operation: "confirm",
    requestDigest: m3Digest,
    state: "unknown",
    remoteId: null,
    nextDueAt: new Date(f.now()),
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const m3OpId = encodeOperationId({
    kind: "op",
    provider: "stripe",
    providerAccountId: f.stripeAccount.id,
    merchantAccountId: f.stripeMerchant.id,
    operationKey: m3ConfirmKey,
  });
  f.registerGatewayOverride(f.stripeMerchant.id, {
    route: { orgId: f.shopA.orgId, paymentProvider: "stripe", accountId: f.stripeAccount.id, merchantAccountId: f.stripeMerchant.id, live: false },
    async findOperation() { return { ok: true as const, value: null }; },
    async retrievePayment(id: string) {
      return {
        ok: true as const,
        value: {
          checkoutId: chkB,
          sessionId: "cs_m3_b",
          paymentId: id,
          chargeId: id,
          amount: { currency: "CAD", minor: 2500n },
          state: "paid" as const,
        },
      };
    },
  } as unknown as PaymentGatewayPort);
  const crossGenericConfirm = await f.requestRecon(f.shopA.orgId, `/${m3OpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "confirm",
      providerReferenceId: "pi_other_checkout_b",
      reason: "Operator supplied Checkout B payment onto Checkout A",
    }),
  });
  f.registerGatewayOverride(f.stripeMerchant.id, null);
  assert.equal(crossGenericConfirm.status, 409, crossGenericConfirm.text);
  const [m3OpAfter] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, m3ConfirmKey));
  assert.equal(m3OpAfter.state, "unknown");
  assert.equal(m3OpAfter.remoteId, null);

  // H3: GET /approvals/:id exposes strictly allowlisted outcome.summary on executed reconciliation resolve!
  const govReqId = ownMarkFail.headers.get("x-governance-request");
  assert.ok(govReqId, "reconciliation resolve must return x-governance-request header");
  const approvalRes = await f.app.request(`/admin/v1/orgs/${f.shopA.orgId}/approvals/${govReqId}`, {
    headers: { authorization: `Bearer ${f.ownerAKey}` },
  });
  assert.equal(approvalRes.status, 200);
  const approvalBody = await approvalRes.json() as { approval: { outcome: Record<string, unknown> } };
  assert.deepEqual(approvalBody.approval.outcome, {
    ok: true,
    summary: {
      httpStatus: 200,
      resourceKind: "reconciliation",
      hasResourceId: true,
      status: "refused",
      contractValid: true,
      provider: "paypal",
      operation: "refund",
      resolution: "mark_failed",
      state: "refused",
      resolutionStatus: "resolved",
      resolved: true,
      providerStatus: "failed",
      nextDueAt: null,
    },
  });

  // M4: GET /orders/:id exposes giftTransactionId (UUID or null) on refund rows!
  const giftTxId = randomUUIDv7();
  await f.adminDb.insert(paymentTransactions).values({
    orgId: f.shopA.orgId,
    id: giftTxId,
    orderId: ppOrder.orderId,
    provider: "store_credit",
    stripeObjectId: `sc_ref_${giftTxId}`,
    providerEventId: `sc_evt_${giftTxId}`,
    kind: "refund",
    status: "succeeded",
    amountMinor: 500n,
    currency: "CAD",
    createdAt: new Date(f.now()),
  });
  const giftRefundId = randomUUIDv7();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: giftRefundId,
    orderId: ppOrder.orderId,
    giftTransactionId: giftTxId,
    status: "succeeded",
    amountMinor: 500n,
    createdAt: new Date(f.now()),
  });
  const orderDetailRes = await f.app.request(`/admin/v1/orgs/${f.shopA.orgId}/orders/${ppOrder.orderId}`, {
    headers: { authorization: `Bearer ${f.ownerAKey}` },
  });
  assert.equal(orderDetailRes.status, 200);
  const orderDetailBody = await orderDetailRes.json() as { refunds: Array<{ id: string; giftTransactionId: string | null }> };
  const giftRefundView = orderDetailBody.refunds.find((r) => r.id === giftRefundId);
  const ppRefundView = orderDetailBody.refunds.find((r) => r.id === ppRef2Key);
  assert.equal(giftRefundView?.giftTransactionId, giftTxId);
  assert.equal(ppRefundView?.giftTransactionId, null);
});

test("PG18: P0-4 manual capture and void reconciliation enforces strict terminal outcomes, settles local order ledger/stock for order_* and provider ops, protects mark_failed, and replays idempotently", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_p04_manual_auth");

  async function seedAuthorizedBraintreeOrder(email: string) {
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], email);
    const checkoutId = randomUUID();
    const createdAt = new Date(f.now());
    const totalMinor = 2500n;
    const [variantRow] = await f.adminDb.select({ productId: variants.productId }).from(variants)
      .where(and(eq(variants.orgId, f.shopA.orgId), eq(variants.id, f.shopA.B.id)));
    const [curLevel] = await f.adminDb.select().from(inventoryLevels).where(and(
      eq(inventoryLevels.orgId, f.shopA.orgId),
      eq(inventoryLevels.variantId, f.shopA.B.id),
      eq(inventoryLevels.locationId, f.shopA.locationId),
    ));
    await f.adminDb.update(carts).set({ status: "checking_out", version: 2 }).where(eq(carts.id, cart.id));
    await f.adminDb.insert(checkouts).values({
      orgId: f.shopA.orgId,
      id: checkoutId,
      cartId: cart.id,
      cartVersion: 1,
      status: "open",
      captureMethod: "manual",
      currency: "CAD",
      subtotalMinor: totalMinor,
      totalMinor,
      lines: [{
        lineId: randomUUID(),
        variantId: f.shopA.B.id,
        productId: variantRow.productId,
        productTitle: "Tee",
        variantTitle: "Large",
        sku: null,
        quantity: 1,
        unitMinor: String(totalMinor),
        discountMinor: "0",
        requiresShipping: true,
        attributes: [],
        allocations: [],
      }],
      paymentProvider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      expiresAt: new Date(f.now() + 3600_000),
      createdAt,
    });
    await f.adminDb.insert(inventoryReservations).values({
      orgId: f.shopA.orgId,
      id: randomUUID(),
      checkoutId,
      variantId: f.shopA.B.id,
      locationId: f.shopA.locationId,
      quantity: 1,
      status: "active",
      expiresAt: new Date(f.now() + 3600_000),
      createdAt,
    });
    await f.adminDb.update(inventoryLevels).set({
      reserved: curLevel.reserved + 1,
    }).where(and(
      eq(inventoryLevels.orgId, f.shopA.orgId),
      eq(inventoryLevels.variantId, f.shopA.B.id),
      eq(inventoryLevels.locationId, f.shopA.locationId),
    ));

    const sess = await f.btGateway.createSession({
      key: `bt-man-sess-${checkoutId}`,
      checkoutId,
      snapshotId: checkoutId,
      method: "embedded",
      capture: "manual",
      amount: { currency: "CAD", minor: totalMinor },
      returnUrl: "https://shop.example/return",
    }, call);
    assert.ok(sess.ok);
    const auth = await f.btGateway.confirm({
      key: `bt-man-conf-${checkoutId}`,
      sessionId: sess.value.id,
      token: f.fakeBraintree.nonce("card"),
    }, call);
    assert.ok(auth.ok && auth.value.paymentId && auth.value.state === "authorized");
    await settleBraintreeCheckout(f.adminDb, f.btRoute, auth.value, createdAt);
    const [order] = await f.adminDb.select().from(orders).where(eq(orders.checkoutId, checkoutId));
    assert.ok(order);
    assert.equal(order.financialStatus, "authorized");
    assert.equal(order.capturedMinor, 0n);
    assert.equal(order.authorizedMinor, totalMinor);
    return { order, checkoutId, paymentId: auth.value.paymentId };
  }

  // 1. Braintree order_capture & paired capture:
  //    While provider is still "authorized", confirm MUST return 409 and keep order authorized!
  const capCase = await seedAuthorizedBraintreeOrder("p04-cap@example.org");
  f.fakeBraintree.timeoutNext = true;
  await assert.rejects(
    withOrg(f.shopA.orgId, () => captureAuthorizedOrder(f.appDb, f.shopA.orgId, capCase.order.id, {
      requestId: randomUUID(),
      actor: "owner",
      checkout: f.deps,
      now: new Date(f.now()),
    })),
    /pending reconciliation/,
  );
  const [orderCapOp] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operation, "order_capture"),
    eq(providerOperations.remoteId, capCase.paymentId),
  ));
  const [provCapOp] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operation, "capture"),
    eq(providerOperations.operationKey, orderCapOp.requestDigest),
  ));
  assert.ok(orderCapOp && provCapOp);
  assert.equal(orderCapOp.state, "unknown");
  assert.equal(provCapOp.state, "unknown");

  const orderCapOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: orderCapOp.operationKey,
  });
  const provCapOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: provCapOp.operationKey,
  });

  // Provider still authorized -> BOTH order_capture and capture MUST reject confirm with 409!
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${orderCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Try confirming capture while still authorized" }),
  })).status, 409);
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${provCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Try confirming provider capture while still authorized" }),
  })).status, 409);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, capCase.order.id)))[0].financialStatus, "authorized");
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, orderCapOp.operationKey)))[0].state, "unknown");

  // Now capture succeeds at Braintree (submitted_for_settlement -> state="paid"):
  // mark_failed MUST reject with 409, and confirm MUST settle the local order + confirm both ops + replay idempotently!
  const submitted = await f.fakeBraintree.transaction.submitForSettlement(capCase.paymentId, "25.00");
  assert.equal(submitted.success, true);

  assert.equal((await f.requestRecon(f.shopA.orgId, `/${orderCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Cannot mark captured order_capture failed" }),
  })).status, 409);
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${provCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Cannot mark captured provider capture failed" }),
  })).status, 409);

  const capConfirmKey = randomUUID();
  const capConfirmRes = await f.requestRecon(f.shopA.orgId, `/${orderCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: capConfirmKey,
    body: JSON.stringify({ resolution: "confirm", reason: "Verified capture completed at Braintree" }),
  });
  assert.equal(capConfirmRes.status, 200, capConfirmRes.text);
  assert.equal(capConfirmRes.json?.state, "confirmed");
  assert.equal(capConfirmRes.json?.resolutionStatus, "resolved");
  assert.equal(capConfirmRes.json?.resolved, true);
  assert.equal(capConfirmRes.json?.providerStatus, "paid");
  assert.equal(capConfirmRes.json?.nextDueAt, null);

  const [capOrderAfter] = await f.adminDb.select().from(orders).where(eq(orders.id, capCase.order.id));
  assert.equal(capOrderAfter.financialStatus, "paid");
  assert.equal(capOrderAfter.capturedMinor, 2500n);
  const capTxs = await f.adminDb.select().from(paymentTransactions).where(and(
    eq(paymentTransactions.orgId, f.shopA.orgId),
    eq(paymentTransactions.orderId, capCase.order.id),
    eq(paymentTransactions.kind, "capture"),
  ));
  assert.equal(capTxs.length, 1);
  assert.equal(capTxs[0].status, "succeeded");
  assert.equal(capTxs[0].amountMinor, 2500n);
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, orderCapOp.operationKey)))[0].state, "confirmed");
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, provCapOp.operationKey)))[0].state, "confirmed");

  // Same Idempotency-Key replays identically without duplicating payment_transactions; new key returns 409!
  const capReplay = await f.requestRecon(f.shopA.orgId, `/${orderCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: capConfirmKey,
    body: JSON.stringify({ resolution: "confirm", reason: "Verified capture completed at Braintree" }),
  });
  assert.equal(capReplay.status, 200);
  assert.deepEqual(capReplay.json, capConfirmRes.json);
  assert.equal((await f.adminDb.select().from(paymentTransactions).where(and(
    eq(paymentTransactions.orgId, f.shopA.orgId),
    eq(paymentTransactions.orderId, capCase.order.id),
    eq(paymentTransactions.kind, "capture"),
  ))).length, 1);
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${orderCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Already confirmed" }),
  })).status, 409);

  // 2. Braintree order_void & paired void:
  //    - provider authorized -> confirm 409 (stays unresolved)
  //    - provider paid -> confirm 409 (NEVER confirm void on paid payment!), mark_failed 200
  //    - provider voided -> mark_failed 409 (void SUCCEEDED!), confirm 200 (voids order, cancels, releases inventory!)
  const voidPaidCase = await seedAuthorizedBraintreeOrder("p04-void-paid@example.org");
  f.fakeBraintree.timeoutNext = true;
  await assert.rejects(
    withOrg(f.shopA.orgId, () => voidAuthorizedOrder(f.appDb, f.shopA.orgId, voidPaidCase.order.id, {
      requestId: randomUUID(),
      actor: "owner",
      checkout: f.deps,
      now: new Date(f.now()),
    })),
    /pending reconciliation/,
  );
  const [voidPaidOrderOp] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operation, "order_void"),
    eq(providerOperations.remoteId, voidPaidCase.paymentId),
  ));
  const [voidPaidProvOp] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operation, "void"),
    eq(providerOperations.operationKey, voidPaidOrderOp.requestDigest),
  ));
  const voidPaidOrderOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: voidPaidOrderOp.operationKey,
  });
  const voidPaidProvOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: voidPaidProvOp.operationKey,
  });

  // Still authorized -> BOTH order_void and void refuse confirm with 409!
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${voidPaidOrderOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Try confirming order_void while authorized" }),
  })).status, 409);
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${voidPaidProvOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Try confirming void while authorized" }),
  })).status, 409);

  // Payment captured at provider (state="paid") -> confirm on order_void/void MUST be 409!
  assert.equal((await f.fakeBraintree.transaction.submitForSettlement(voidPaidCase.paymentId, "25.00")).success, true);
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${voidPaidOrderOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Try confirming order_void when payment is paid" }),
  })).status, 409);
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${voidPaidProvOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Try confirming void when payment is paid" }),
  })).status, 409);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, voidPaidCase.order.id)))[0].financialStatus, "authorized");

  // mark_failed on order_void when provider is paid SUCCEEDS (capture beat void -> void failed),
  // retires paired void op, AND reconciles the paid capture locally (order becomes paid with capture tx)!
  const voidPaidFailRes = await f.requestRecon(f.shopA.orgId, `/${voidPaidOrderOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Payment was captured; void did not succeed" }),
  });
  assert.equal(voidPaidFailRes.status, 200, voidPaidFailRes.text);
  assert.equal(voidPaidFailRes.json?.state, "refused");
  assert.equal(voidPaidFailRes.json?.resolutionStatus, "resolved");
  assert.equal(voidPaidFailRes.json?.resolved, true);
  assert.equal(voidPaidFailRes.json?.providerStatus, "paid");
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, voidPaidProvOp.operationKey)))[0].state, "refused");
  const [voidPaidOrderAfter] = await f.adminDb.select().from(orders).where(eq(orders.id, voidPaidCase.order.id));
  assert.equal(voidPaidOrderAfter.financialStatus, "paid");
  assert.equal(voidPaidOrderAfter.capturedMinor, 2500n);
  const voidPaidCapTxs = await f.adminDb.select().from(paymentTransactions).where(and(
    eq(paymentTransactions.orgId, f.shopA.orgId),
    eq(paymentTransactions.orderId, voidPaidCase.order.id),
    eq(paymentTransactions.kind, "capture"),
    eq(paymentTransactions.status, "succeeded"),
  ));
  assert.equal(voidPaidCapTxs.length, 1);

  // Now real void case: provider transitions to "voided"!
  const [levelBeforeVoid] = await f.adminDb.select().from(inventoryLevels).where(and(
    eq(inventoryLevels.orgId, f.shopA.orgId),
    eq(inventoryLevels.variantId, f.shopA.B.id),
  ));
  const voidOkCase = await seedAuthorizedBraintreeOrder("p04-void-ok@example.org");
  f.fakeBraintree.timeoutNext = true;
  await assert.rejects(
    withOrg(f.shopA.orgId, () => voidAuthorizedOrder(f.appDb, f.shopA.orgId, voidOkCase.order.id, {
      requestId: randomUUID(),
      actor: "owner",
      checkout: f.deps,
      now: new Date(f.now()),
    })),
    /pending reconciliation/,
  );
  const [voidOkOrderOp] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operation, "order_void"),
    eq(providerOperations.remoteId, voidOkCase.paymentId),
  ));
  const [voidOkProvOp] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operation, "void"),
    eq(providerOperations.operationKey, voidOkOrderOp.requestDigest),
  ));
  const voidOkOrderOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: voidOkOrderOp.operationKey,
  });
  const voidOkProvOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: voidOkProvOp.operationKey,
  });

  // Void succeeds at Braintree:
  assert.equal((await f.fakeBraintree.transaction.void(voidOkCase.paymentId)).success, true);

  // mark_failed on voided order_void & void MUST return 409 ("voided" means void SUCCEEDED, NEVER failed!)
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${voidOkOrderOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Must reject voided on order_void mark_failed" }),
  })).status, 409);
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${voidOkProvOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Must reject voided on void mark_failed" }),
  })).status, 409);

  // confirm on order_void settles void locally: order voided + cancelled, void tx recorded, stock restocked!
  const voidConfirmRes = await f.requestRecon(f.shopA.orgId, `/${voidOkOrderOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Verified Braintree authorization voided" }),
  });
  assert.equal(voidConfirmRes.status, 200, voidConfirmRes.text);
  assert.equal(voidConfirmRes.json?.state, "confirmed");
  assert.equal(voidConfirmRes.json?.resolutionStatus, "resolved");
  assert.equal(voidConfirmRes.json?.resolved, true);
  assert.equal(voidConfirmRes.json?.providerStatus, "voided");
  assert.equal(voidConfirmRes.json?.nextDueAt, null);

  const [voidOrderAfter] = await f.adminDb.select().from(orders).where(eq(orders.id, voidOkCase.order.id));
  assert.equal(voidOrderAfter.financialStatus, "voided");
  assert.equal(voidOrderAfter.status, "cancelled");
  const voidTxs = await f.adminDb.select().from(paymentTransactions).where(and(
    eq(paymentTransactions.orgId, f.shopA.orgId),
    eq(paymentTransactions.orderId, voidOkCase.order.id),
    eq(paymentTransactions.kind, "void"),
  ));
  assert.equal(voidTxs.length, 1);
  assert.equal(voidTxs[0].status, "succeeded");
  const [levelAfterVoid] = await f.adminDb.select().from(inventoryLevels).where(and(
    eq(inventoryLevels.orgId, f.shopA.orgId),
    eq(inventoryLevels.variantId, f.shopA.B.id),
    eq(inventoryLevels.locationId, f.shopA.locationId),
  ));
  assert.equal(levelAfterVoid.committed, levelBeforeVoid.committed, "void settlement must release committed inventory");
  assert.equal(levelAfterVoid.reserved, levelBeforeVoid.reserved, "void settlement must leave no stale reserved inventory");
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, voidOkOrderOp.operationKey)))[0].state, "confirmed");
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, voidOkProvOp.operationKey)))[0].state, "confirmed");

  // 3. Standalone provider-level capture op (no order_capture row) & PayPal order_capture (authId -> captureId transition):
  const standaloneCapCase = await seedAuthorizedBraintreeOrder("p04-standalone-cap@example.org");
  const standaloneCapKey = `bt-standalone-cap-${randomUUID()}`;
  const standaloneCapDigest = digest(["bt-cap", standaloneCapKey]);
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.shopA.orgId,
    id: standaloneCapDigest.slice(0, 32),
    money: { checkoutId: standaloneCapCase.checkoutId, minor: "2500", currency: "CAD", scope: `payment:${standaloneCapCase.paymentId}` },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: new Date(f.now()),
  });
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: standaloneCapKey,
    operation: "capture",
    requestDigest: standaloneCapDigest,
    state: "unknown",
    remoteId: null,
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const standaloneCapOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: standaloneCapKey,
  });
  // Still authorized -> 409; once submitted -> 200 and settles local order!
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${standaloneCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Standalone capture while still authorized" }),
  })).status, 409);
  assert.equal((await f.fakeBraintree.transaction.submitForSettlement(standaloneCapCase.paymentId, "25.00")).success, true);
  const standaloneCapRes = await f.requestRecon(f.shopA.orgId, `/${standaloneCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Standalone provider capture verified" }),
  });
  assert.equal(standaloneCapRes.status, 200, standaloneCapRes.text);
  assert.equal(standaloneCapRes.json?.resolved, true);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, standaloneCapCase.order.id)))[0].financialStatus, "paid");

  // PayPal manual authorization order_capture (auth A... -> capture C...):
  const ppGw = f.makePayPalGateway();
  const ppCart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], "p04-pp-man@example.org");
  const ppChkId = randomUUID();
  const ppCreatedAt = new Date(f.now());
  const [ppVariantRow] = await f.adminDb.select({ productId: variants.productId }).from(variants)
    .where(and(eq(variants.orgId, f.shopA.orgId), eq(variants.id, f.shopA.B.id)));
  const [ppCurLevel] = await f.adminDb.select().from(inventoryLevels).where(and(
    eq(inventoryLevels.orgId, f.shopA.orgId),
    eq(inventoryLevels.variantId, f.shopA.B.id),
    eq(inventoryLevels.locationId, f.shopA.locationId),
  ));
  await f.adminDb.update(carts).set({ status: "checking_out", version: 2 }).where(eq(carts.id, ppCart.id));
  await f.adminDb.insert(checkouts).values({
    orgId: f.shopA.orgId,
    id: ppChkId,
    cartId: ppCart.id,
    cartVersion: 1,
    status: "open",
    captureMethod: "manual",
    currency: "CAD",
    subtotalMinor: 2500n,
    totalMinor: 2500n,
    lines: [{
      lineId: randomUUID(),
      variantId: f.shopA.B.id,
      productId: ppVariantRow.productId,
      productTitle: "Tee",
      variantTitle: "Large",
      sku: null,
      quantity: 1,
      unitMinor: "2500",
      discountMinor: "0",
      requiresShipping: false,
      attributes: [],
      allocations: [],
    }],
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    expiresAt: new Date(f.now() + 3600_000),
    createdAt: ppCreatedAt,
  });
  await f.adminDb.insert(inventoryReservations).values({
    orgId: f.shopA.orgId,
    id: randomUUID(),
    checkoutId: ppChkId,
    variantId: f.shopA.B.id,
    locationId: f.shopA.locationId,
    quantity: 1,
    status: "active",
    expiresAt: new Date(f.now() + 3600_000),
    createdAt: ppCreatedAt,
  });
  await f.adminDb.update(inventoryLevels).set({
    reserved: ppCurLevel.reserved + 1,
  }).where(and(
    eq(inventoryLevels.orgId, f.shopA.orgId),
    eq(inventoryLevels.variantId, f.shopA.B.id),
    eq(inventoryLevels.locationId, f.shopA.locationId),
  ));
  const ppSess = await ppGw.createSession({
    key: `pp-man-sess-${ppChkId}`,
    checkoutId: ppChkId,
    snapshotId: ppChkId,
    method: "paypal",
    capture: "manual",
    amount: { currency: "CAD", minor: 2500n },
    returnUrl: "https://shop.example/return",
    shippingRequired: false,
  }, call);
  assert.ok(ppSess.ok);
  await f.adminDb.update(checkouts).set({ providerSessionId: ppSess.value.id }).where(eq(checkouts.id, ppChkId));
  f.fakePayPal.approve(ppSess.value.id);
  const ppAuth = await ppGw.confirm({ key: `paypal_confirm_${ppChkId}`, sessionId: ppSess.value.id, token: ppSess.value.id }, call);
  assert.ok(ppAuth.ok && ppAuth.value.paymentId && ppAuth.value.state === "authorized");
  await f.adminDb.transaction((tx) => applyGatewayCheckout(tx, f.ppRoute, ppAuth.value, ppCreatedAt, { shippingVerified: true }));
  const [ppManOrder] = await f.adminDb.select().from(orders).where(eq(orders.checkoutId, ppChkId));
  assert.ok(ppManOrder && ppManOrder.financialStatus === "authorized");

  const ppCapReqId = randomUUID();
  const ppOrderCapKey = `order:${ppManOrder.id}:${ppCapReqId}:2500`;
  const ppOrderCapDigest = createHash("sha256").update([f.shopA.orgId, "order_capture", ppOrderCapKey, ppAuth.value.paymentId].join("/")).digest("hex");
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ppOrderCapKey,
    operation: "order_capture",
    requestDigest: ppOrderCapDigest,
    remoteId: ppAuth.value.paymentId,
    state: "unknown",
    createdAt: ppCreatedAt,
    updatedAt: ppCreatedAt,
  });
  const ppOrderCapOpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ppOrderCapKey,
  });
  // While PayPal auth is still CREATED (authorized), confirm MUST return 409!
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${ppOrderCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "PayPal auth still authorized" }),
  })).status, 409);

  // Capture at PayPal (auth A... -> capture C...) -> confirm on order_capture settles order locally!
  const ppCaptured = await ppGw.capture({
    key: ppOrderCapDigest,
    paymentId: ppAuth.value.paymentId,
    amount: { currency: "CAD", minor: 2500n },
  }, call);
  assert.ok(ppCaptured.ok && ppCaptured.value.chargeId);
  const ppCapConfirmRes = await f.requestRecon(f.shopA.orgId, `/${ppOrderCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Verified PayPal capture completed" }),
  });
  assert.equal(ppCapConfirmRes.status, 200, ppCapConfirmRes.text);
  assert.equal(ppCapConfirmRes.json?.resolved, true);
  assert.equal(ppCapConfirmRes.json?.providerReferenceId, ppCaptured.value.chargeId);
  const [ppManOrderAfter] = await f.adminDb.select().from(orders).where(eq(orders.id, ppManOrder.id));
  assert.equal(ppManOrderAfter.financialStatus, "paid");
  assert.equal(ppManOrderAfter.capturedMinor, 2500n);
  assert.equal(ppManOrderAfter.providerChargeId, ppCaptured.value.chargeId);

  // 4. mark_failed on timed-out order_capture while still authorized marks BOTH ops refused and leaves order authorized!
  const failAuthCase = await seedAuthorizedBraintreeOrder("p04-fail-auth@example.org");
  f.fakeBraintree.timeoutNext = true;
  await assert.rejects(
    withOrg(f.shopA.orgId, () => captureAuthorizedOrder(f.appDb, f.shopA.orgId, failAuthCase.order.id, {
      requestId: randomUUID(),
      actor: "owner",
      checkout: f.deps,
      now: new Date(f.now()),
    })),
    /pending reconciliation/,
  );
  const [failAuthOrderOp] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operation, "order_capture"),
    eq(providerOperations.remoteId, failAuthCase.paymentId),
  ));
  const [failAuthProvOp] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operation, "capture"),
    eq(providerOperations.operationKey, failAuthOrderOp.requestDigest),
  ));
  const failAuthOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: failAuthOrderOp.operationKey,
  });

  // Copilot H1: active lease on paired capture op MUST block mark_failed with 409 (neither row retired)!
  await f.adminDb.update(providerOperations).set({
    state: "sent",
    leaseUntil: new Date(Date.now() + 300_000),
  }).where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, failAuthProvOp.operationKey)));
  const activeLeaseReject = await f.requestRecon(f.shopA.orgId, `/${failAuthOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Try failing while paired capture lease is live" }),
  });
  assert.equal(activeLeaseReject.status, 409, activeLeaseReject.text);
  assert.match(activeLeaseReject.text, /active lease/i);
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, failAuthOrderOp.operationKey)))[0].state, "unknown");
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, failAuthProvOp.operationKey)))[0].state, "sent");

  // Restore expired lease, then simulate attempt fence bump during provider lookup -> MUST reject 409!
  await f.adminDb.update(providerOperations).set({
    state: "unknown",
    leaseUntil: null,
  }).where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, failAuthProvOp.operationKey)));
  const origRetrieve = f.btGateway.retrievePayment.bind(f.btGateway);
  let bumpedFence = false;
  f.registerGatewayOverride(f.btRoute.merchantAccountId, {
    ...f.btGateway,
    retrievePayment: async (id: string, opts: Parameters<PaymentGatewayPort["retrievePayment"]>[1]) => {
      const res = await origRetrieve(id, opts);
      if (!bumpedFence) {
        bumpedFence = true;
        await f.adminDb.update(providerOperations).set({ attemptFence: failAuthProvOp.attemptFence + 1 })
          .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, failAuthProvOp.operationKey)));
      }
      return res;
    },
  } as unknown as PaymentGatewayPort);
  const fenceBumpReject = await f.requestRecon(f.shopA.orgId, `/${failAuthOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Try failing after attempt fence moved during lookup" }),
  });
  f.registerGatewayOverride(f.btRoute.merchantAccountId, null);
  assert.equal(fenceBumpReject.status, 409, fenceBumpReject.text);
  assert.match(fenceBumpReject.text, /attempt changed/i);
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, failAuthOrderOp.operationKey)))[0].state, "unknown");

  const markFailAuthRes = await f.requestRecon(f.shopA.orgId, `/${failAuthOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Verified capture never executed; authorization remains open" }),
  });
  assert.equal(markFailAuthRes.status, 200, markFailAuthRes.text);
  assert.equal(markFailAuthRes.json?.state, "refused");
  assert.equal(markFailAuthRes.json?.resolved, true);
  assert.equal(markFailAuthRes.json?.providerStatus, "authorized");
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, failAuthOrderOp.operationKey)))[0].state, "refused");
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, failAuthProvOp.operationKey)))[0].state, "refused");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, failAuthCase.order.id)))[0].financialStatus, "authorized");
});

test("PG18: P0-5 direct external_refund reconciliation enforces operation-specific correlation attribution on both confirm and mark_failed for PayPal and Braintree", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_p05_direct_refund");

  const tokRes = await f.fakePayPal.fetch("https://api-m.sandbox.paypal.com/v1/oauth2/token", {
    method: "POST",
    headers: { authorization: "Basic " + Buffer.from("platform:test-only").toString("base64"), "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const ppToken = (await tokRes.json() as { access_token: string }).access_token;
  const ppAssertion = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") + "."
    + Buffer.from(JSON.stringify({ iss: "platform", payer_id: "PP_RECON_SELLER" })).toString("base64url") + ".";

  const createPayPalRefund = async (captureId: string, value: string, status: "COMPLETED" | "FAILED", customId?: string) => {
    f.fakePayPal.nextRefundStatus = status;
    const res = await f.fakePayPal.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${captureId}/refund`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ppToken}`,
        "paypal-auth-assertion": ppAssertion,
        "paypal-request-id": "pp-p05-" + randomUUID(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        amount: { currency_code: "CAD", value },
        ...(customId !== undefined ? { custom_id: customId } : {}),
      }),
    });
    assert.equal(res.status, 201);
    return (await res.json() as { id: string }).id;
  };

  // --- PayPal direct external_refund (rf_...) ---
  const ppOrder1 = await f.placePayPalOrder(10_000n);
  const ppOrder2 = await f.placePayPalOrder(10_000n);

  const ppUnboundConfirmId = randomUUID();
  const ppUnboundFailId = randomUUID();
  const ppBoundMismatchId = randomUUID();
  await f.adminDb.insert(refunds).values([
    {
      orgId: f.shopA.orgId,
      id: ppUnboundConfirmId,
      orderId: ppOrder1.orderId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      providerPaymentId: ppOrder1.paymentId,
      providerRefundId: null,
      status: "pending",
      amountMinor: 500n,
      createdAt: new Date(f.now()),
    },
    {
      orgId: f.shopA.orgId,
      id: ppUnboundFailId,
      orderId: ppOrder1.orderId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      providerPaymentId: ppOrder1.paymentId,
      providerRefundId: null,
      status: "pending",
      amountMinor: 500n,
      createdAt: new Date(f.now()),
    },
  ]);

  const ppUnrelatedOk = await createPayPalRefund(ppOrder1.captureId, "5.00", "COMPLETED", paypalRefundAttemptCustomId(randomUUID(), 1));
  const ppUnrelatedFail = await createPayPalRefund(ppOrder1.captureId, "5.00", "FAILED", paypalRefundAttemptCustomId(randomUUID(), 1));
  const ppMissingTagOk = await createPayPalRefund(ppOrder1.captureId, "5.00", "COMPLETED");
  const ppMissingTagFail = await createPayPalRefund(ppOrder1.captureId, "5.00", "FAILED");
  const ppWrongParentOk = await createPayPalRefund(ppOrder2.captureId, "5.00", "COMPLETED", paypalRefundAttemptCustomId(ppUnboundConfirmId, 1));
  const ppWrongParentFail = await createPayPalRefund(ppOrder2.captureId, "5.00", "FAILED", paypalRefundAttemptCustomId(ppUnboundFailId, 1));
  const ppMatchingOk = await createPayPalRefund(ppOrder1.captureId, "5.00", "COMPLETED", paypalRefundAttemptCustomId(ppUnboundConfirmId, 1));
  const ppMatchingFail = await createPayPalRefund(ppOrder1.captureId, "5.00", "FAILED", paypalRefundAttemptCustomId(ppUnboundFailId, 1));

  const ppConfirmOpId = encodeOperationId({ kind: "refund", refundId: ppUnboundConfirmId });
  const ppFailOpId = encodeOperationId({ kind: "refund", refundId: ppUnboundFailId });

  for (const badRef of [ppUnrelatedOk, ppMissingTagOk, ppWrongParentOk]) {
    const res = await f.requestRecon(f.shopA.orgId, `/${ppConfirmOpId}/resolve`, {
      method: "POST",
      token: f.ownerAKey,
      idempotencyKey: randomUUID(),
      body: JSON.stringify({ resolution: "confirm", providerReferenceId: badRef, reason: "Unattributed PayPal refund" }),
    });
    assert.equal(res.status, 409, `PayPal unbound confirm must reject ${badRef}: ${res.text}`);
  }
  for (const badRef of [ppUnrelatedFail, ppMissingTagFail, ppWrongParentFail]) {
    const res = await f.requestRecon(f.shopA.orgId, `/${ppFailOpId}/resolve`, {
      method: "POST",
      token: f.ownerAKey,
      idempotencyKey: randomUUID(),
      body: JSON.stringify({ resolution: "mark_failed", providerReferenceId: badRef, reason: "Unattributed PayPal failure" }),
    });
    assert.equal(res.status, 409, `PayPal unbound mark_failed must reject ${badRef}: ${res.text}`);
  }
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, ppUnboundConfirmId)))[0].providerRefundId, null);
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, ppUnboundFailId)))[0].providerRefundId, null);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, ppOrder1.orderId)))[0].refundedMinor, 0n);

  // Already-bound PayPal refund with explicitly contradicting custom_id is ALSO rejected!
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: ppBoundMismatchId,
    orderId: ppOrder1.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrder1.paymentId,
    providerRefundId: ppUnrelatedOk,
    status: "pending",
    amountMinor: 500n,
    createdAt: new Date(f.now()),
  });
  const ppBoundMismatchOpId = encodeOperationId({ kind: "refund", refundId: ppBoundMismatchId });
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${ppBoundMismatchOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Contradicting tag on bound PayPal refund" }),
  })).status, 409);

  // Matching PayPal correlation tag succeeds on BOTH confirm AND mark_failed!
  const ppConfirmGood = await f.requestRecon(f.shopA.orgId, `/${ppConfirmOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", providerReferenceId: ppMatchingOk, reason: "Verified correlated PayPal refund" }),
  });
  assert.equal(ppConfirmGood.status, 200, ppConfirmGood.text);
  const [ppConfirmRow] = await f.adminDb.select().from(refunds).where(eq(refunds.id, ppUnboundConfirmId));
  assert.equal(ppConfirmRow.status, "succeeded");
  assert.equal(ppConfirmRow.providerRefundId, ppMatchingOk);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, ppOrder1.orderId)))[0].refundedMinor, 500n);

  const ppFailGood = await f.requestRecon(f.shopA.orgId, `/${ppFailOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", providerReferenceId: ppMatchingFail, reason: "Verified correlated failed PayPal refund" }),
  });
  assert.equal(ppFailGood.status, 200, ppFailGood.text);
  const [ppFailRow] = await f.adminDb.select().from(refunds).where(eq(refunds.id, ppUnboundFailId));
  assert.equal(ppFailRow.status, "failed");
  assert.equal(ppFailRow.providerRefundId, ppMatchingFail);

  // --- Braintree direct external_refund (rf_...) ---
  const btOrder1 = await f.placeBraintreeOrder(10_000n);
  const btOrder2 = await f.placeBraintreeOrder(10_000n);
  const createBtRefund = async (paymentId: string, amount: string, terminal: "settled" | "settlement_declined", orderId?: string) => {
    const res = await f.fakeBraintree.transaction.refund(paymentId, orderId ? { amount, orderId } : amount);
    assert.equal(res.success, true);
    const tx = res.transaction!;
    if (terminal === "settled") f.fakeBraintree.settle(tx.id);
    else f.fakeBraintree.transactions.get(tx.id)!.status = "settlement_declined";
    return tx.id;
  };

  const btUnboundConfirmId = randomUUID();
  const btUnboundFailId = randomUUID();
  const btBoundMismatchId = randomUUID();
  await f.adminDb.insert(refunds).values([
    {
      orgId: f.shopA.orgId,
      id: btUnboundConfirmId,
      orderId: btOrder1.orderId,
      paymentProvider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      providerPaymentId: btOrder1.paymentId,
      providerRefundId: null,
      status: "pending",
      amountMinor: 500n,
      createdAt: new Date(f.now()),
    },
    {
      orgId: f.shopA.orgId,
      id: btUnboundFailId,
      orderId: btOrder1.orderId,
      paymentProvider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      providerPaymentId: btOrder1.paymentId,
      providerRefundId: null,
      status: "pending",
      amountMinor: 500n,
      createdAt: new Date(f.now()),
    },
  ]);

  const btUnrelatedOk = await createBtRefund(btOrder1.paymentId, "5.00", "settled", braintreeRefundOrderId(randomUUID()));
  const btUnrelatedFail = await createBtRefund(btOrder1.paymentId, "5.00", "settlement_declined", braintreeRefundOrderId(randomUUID()));
  const btMissingTagOk = await createBtRefund(btOrder1.paymentId, "5.00", "settled");
  const btMissingTagFail = await createBtRefund(btOrder1.paymentId, "5.00", "settlement_declined");
  const btWrongParentOk = await createBtRefund(btOrder2.paymentId, "5.00", "settled", braintreeRefundOrderId(btUnboundConfirmId));
  const btWrongParentFail = await createBtRefund(btOrder2.paymentId, "5.00", "settlement_declined", braintreeRefundOrderId(btUnboundFailId));
  const btMatchingOk = await createBtRefund(btOrder1.paymentId, "5.00", "settled", braintreeRefundOrderId(btUnboundConfirmId));
  const btMatchingFail = await createBtRefund(btOrder1.paymentId, "5.00", "settlement_declined", braintreeRefundOrderId(btUnboundFailId));

  const btConfirmOpId = encodeOperationId({ kind: "refund", refundId: btUnboundConfirmId });
  const btFailOpId = encodeOperationId({ kind: "refund", refundId: btUnboundFailId });

  for (const badRef of [btUnrelatedOk, btMissingTagOk, btWrongParentOk]) {
    const res = await f.requestRecon(f.shopA.orgId, `/${btConfirmOpId}/resolve`, {
      method: "POST",
      token: f.ownerAKey,
      idempotencyKey: randomUUID(),
      body: JSON.stringify({ resolution: "confirm", providerReferenceId: badRef, reason: "Unattributed Braintree refund" }),
    });
    assert.equal(res.status, 409, `Braintree unbound confirm must reject ${badRef}: ${res.text}`);
  }
  for (const badRef of [btUnrelatedFail, btMissingTagFail, btWrongParentFail]) {
    const res = await f.requestRecon(f.shopA.orgId, `/${btFailOpId}/resolve`, {
      method: "POST",
      token: f.ownerAKey,
      idempotencyKey: randomUUID(),
      body: JSON.stringify({ resolution: "mark_failed", providerReferenceId: badRef, reason: "Unattributed Braintree failure" }),
    });
    assert.equal(res.status, 409, `Braintree unbound mark_failed must reject ${badRef}: ${res.text}`);
  }
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, btUnboundConfirmId)))[0].providerRefundId, null);
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, btUnboundFailId)))[0].providerRefundId, null);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, btOrder1.orderId)))[0].refundedMinor, 0n);

  // Already-bound Braintree refund with contradicting orderId is ALSO rejected!
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: btBoundMismatchId,
    orderId: btOrder1.orderId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    providerPaymentId: btOrder1.paymentId,
    providerRefundId: btUnrelatedOk,
    status: "pending",
    amountMinor: 500n,
    createdAt: new Date(f.now()),
  });
  const btBoundMismatchOpId = encodeOperationId({ kind: "refund", refundId: btBoundMismatchId });
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${btBoundMismatchOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Contradicting tag on bound Braintree refund" }),
  })).status, 409);

  // Matching Braintree correlation tag succeeds on BOTH confirm AND mark_failed!
  const btConfirmGood = await f.requestRecon(f.shopA.orgId, `/${btConfirmOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", providerReferenceId: btMatchingOk, reason: "Verified correlated Braintree refund" }),
  });
  assert.equal(btConfirmGood.status, 200, btConfirmGood.text);
  const [btConfirmRow] = await f.adminDb.select().from(refunds).where(eq(refunds.id, btUnboundConfirmId));
  assert.equal(btConfirmRow.status, "succeeded");
  assert.equal(btConfirmRow.providerRefundId, btMatchingOk);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, btOrder1.orderId)))[0].refundedMinor, 500n);

  const btFailGood = await f.requestRecon(f.shopA.orgId, `/${btFailOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", providerReferenceId: btMatchingFail, reason: "Verified correlated failed Braintree refund" }),
  });
  assert.equal(btFailGood.status, 200, btFailGood.text);
  const [btFailRow] = await f.adminDb.select().from(refunds).where(eq(refunds.id, btUnboundFailId));
  assert.equal(btFailRow.status, "failed");
  assert.equal(btFailRow.providerRefundId, btMatchingFail);
});

test("PG18: P1-3 Braintree submitted_for_settlement stays visible in reconciliation queue, counts, and pagination after confirm until poller sees settled or escalates settlement_declined", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_p13_bt_settlement_queue");

  async function seedTimedOutBraintreeSubmittedCheckout(email: string) {
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], email);
    const checkoutId = randomUUID();
    const createdAt = new Date(f.now());
    const [variantRow] = await f.adminDb.select({ productId: variants.productId }).from(variants)
      .where(and(eq(variants.orgId, f.shopA.orgId), eq(variants.id, f.shopA.B.id)));
    const [curLevel] = await f.adminDb.select().from(inventoryLevels).where(and(
      eq(inventoryLevels.orgId, f.shopA.orgId),
      eq(inventoryLevels.variantId, f.shopA.B.id),
      eq(inventoryLevels.locationId, f.shopA.locationId),
    ));
    await f.adminDb.update(carts).set({ status: "checking_out", version: 2 }).where(eq(carts.id, cart.id));
    await f.adminDb.insert(checkouts).values({
      orgId: f.shopA.orgId,
      id: checkoutId,
      cartId: cart.id,
      cartVersion: 1,
      status: "open",
      currency: "CAD",
      subtotalMinor: 2500n,
      totalMinor: 2500n,
      lines: [{
        lineId: randomUUID(),
        variantId: f.shopA.B.id,
        productId: variantRow.productId,
        productTitle: "Tee",
        variantTitle: "Large",
        sku: null,
        quantity: 1,
        unitMinor: "2500",
        discountMinor: "0",
        requiresShipping: true,
        attributes: [],
        allocations: [],
      }],
      paymentProvider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      expiresAt: new Date(f.now() + 3600_000),
      createdAt,
    });
    await f.adminDb.insert(inventoryReservations).values({
      orgId: f.shopA.orgId,
      id: randomUUID(),
      checkoutId,
      variantId: f.shopA.B.id,
      locationId: f.shopA.locationId,
      quantity: 1,
      status: "active",
      expiresAt: new Date(f.now() + 3600_000),
      createdAt,
    });
    await f.adminDb.update(inventoryLevels).set({
      reserved: curLevel.reserved + 1,
    }).where(and(
      eq(inventoryLevels.orgId, f.shopA.orgId),
      eq(inventoryLevels.variantId, f.shopA.B.id),
      eq(inventoryLevels.locationId, f.shopA.locationId),
    ));
    const sess = await f.btGateway.createSession({
      key: `bt-p13-sess-${checkoutId}`,
      checkoutId,
      snapshotId: checkoutId,
      method: "embedded",
      capture: "auto",
      amount: { currency: "CAD", minor: 2500n },
      returnUrl: "https://shop.example/return",
    }, call);
    assert.ok(sess.ok);
    const confirmKey = `bt-p13-conf-${checkoutId}`;
    f.fakeBraintree.loseNextResponse = true;
    const lostConfirm = await f.btGateway.confirm({
      key: confirmKey,
      sessionId: sess.value.id,
      token: f.fakeBraintree.nonce("card"),
    }, call);
    assert.equal(lostConfirm.ok, false);
    const tx = [...f.fakeBraintree.transactions.values()].find((item) => item.orderId === confirmKey)!;
    assert.equal(tx.status, "submitted_for_settlement");
    const opId = encodeOperationId({
      kind: "op",
      provider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      operationKey: confirmKey,
    });
    return { checkoutId, confirmKey, opId, txId: tx.id };
  }

  // Scenario A: submitted_for_settlement -> confirm -> stays in queue + counts + pagination -> poller settles -> leaves queue!
  const settleCase = await seedTimedOutBraintreeSubmittedCheckout("p13-settle@example.org");
  const resolveSettle = await f.requestRecon(f.shopA.orgId, `/${settleCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Recover submitted Braintree sale" }),
  });
  assert.equal(resolveSettle.status, 200, resolveSettle.text);
  assert.equal(resolveSettle.json?.state, "reconciling");
  assert.equal(resolveSettle.json?.resolutionStatus, "provider_pending");
  assert.equal(resolveSettle.json?.resolved, false);
  assert.equal(resolveSettle.json?.providerStatus, "submitted_for_settlement");
  assert.ok(typeof resolveSettle.json?.nextDueAt === "string");

  const [placedOrder] = await f.adminDb.select().from(orders).where(eq(orders.checkoutId, settleCase.checkoutId));
  assert.ok(placedOrder, "order must already exist after Braintree confirm resolution");
  assert.equal(placedOrder.financialStatus, "paid");

  // Reload queue: confirmed payment with existing order and nextDueAt != null MUST stay visible!
  const queueAfterConfirm = (await f.requestRecon(f.shopA.orgId, "?provider=braintree", {
    method: "GET",
    token: f.ownerAKey,
  })).json as unknown as ReconciliationListResponse;
  assert.equal(queueAfterConfirm.counts.total, 1);
  assert.equal(queueAfterConfirm.counts.reconciling, 1);
  assert.equal(queueAfterConfirm.counts.needsManualResolution, 0);
  assert.equal(queueAfterConfirm.counts.unsettledConfirmed, 0);
  assert.equal(queueAfterConfirm.items.length, 1);
  assert.equal(queueAfterConfirm.items[0].operationId, settleCase.opId);
  assert.equal(queueAfterConfirm.items[0].state, "reconciling");
  assert.equal(queueAfterConfirm.items[0].reason, "pending_provider_settlement");
  assert.equal(queueAfterConfirm.items[0].orderId, placedOrder.id);

  // Pagination across multiple items with limit=1 preserves exact counts and surfaces the pending Braintree item cleanly.
  const extraManualKey = `bt-p13-manual-${randomUUID()}`;
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: extraManualKey,
    operation: "refund",
    requestDigest: digest(["p13-manual", extraManualKey]),
    state: "unknown",
    lastErrorCode: "manual_review",
    nextDueAt: null,
    createdAt: new Date(f.now() - 10_000),
    updatedAt: new Date(f.now() - 10_000),
  });
  const page1 = (await f.requestRecon(f.shopA.orgId, "?provider=braintree&limit=1", {
    method: "GET",
    token: f.ownerAKey,
  })).json as unknown as ReconciliationListResponse;
  assert.equal(page1.counts.total, 2);
  assert.equal(page1.counts.needsManualResolution, 1);
  assert.equal(page1.counts.reconciling, 1);
  assert.equal(page1.items.length, 1);
  assert.ok(page1.nextCursor);
  const page2 = (await f.requestRecon(f.shopA.orgId, `?provider=braintree&limit=1&cursor=${encodeURIComponent(page1.nextCursor!)}`, {
    method: "GET",
    token: f.ownerAKey,
  })).json as unknown as ReconciliationListResponse;
  assert.equal(page2.counts.total, 2);
  assert.equal(page2.items.length, 1);
  assert.equal(page2.items[0].operationId, settleCase.opId);
  assert.equal(page2.nextCursor, null);
  await f.adminDb.delete(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operationKey, extraManualKey),
  ));

  // Polling while still submitted_for_settlement keeps it in queue!
  await pollBraintreeTransactions(f.appDb, f.btGateway, f.shopA.orgId, new Date(Date.now() + 60_000));
  const queueStillPending = (await f.requestRecon(f.shopA.orgId, "?provider=braintree", {
    method: "GET",
    token: f.ownerAKey,
  })).json as unknown as ReconciliationListResponse;
  assert.equal(queueStillPending.counts.total, 1);
  assert.equal(queueStillPending.counts.reconciling, 1);

  // Settle in Braintree -> poller clears nextDueAt -> leaves queue, counts drop to 0!
  f.fakeBraintree.settle(settleCase.txId);
  await pollBraintreeTransactions(f.appDb, f.btGateway, f.shopA.orgId, new Date(Date.now() + 10 * 60_000));
  const [settledOpRow] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, settleCase.confirmKey));
  assert.equal(settledOpRow.state, "confirmed");
  assert.equal(settledOpRow.nextDueAt, null);
  const queueAfterSettled = (await f.requestRecon(f.shopA.orgId, "?provider=braintree", {
    method: "GET",
    token: f.ownerAKey,
  })).json as unknown as ReconciliationListResponse;
  assert.equal(queueAfterSettled.counts.total, 0);
  assert.equal(queueAfterSettled.counts.reconciling, 0);
  assert.deepEqual(queueAfterSettled.items, []);

  // Scenario B: submitted_for_settlement -> confirm -> poller sees settlement_declined -> flags order & escalates to needs_manual_resolution!
  const declineCase = await seedTimedOutBraintreeSubmittedCheckout("p13-decline@example.org");
  const resolveDecline = await f.requestRecon(f.shopA.orgId, `/${declineCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Recover Braintree sale that later declines settlement" }),
  });
  assert.equal(resolveDecline.status, 200, resolveDecline.text);
  assert.equal(resolveDecline.json?.resolutionStatus, "provider_pending");
  assert.equal(resolveDecline.json?.resolved, false);

  f.fakeBraintree.transactions.get(declineCase.txId)!.status = "settlement_declined";
  await pollBraintreeTransactions(f.appDb, f.btGateway, f.shopA.orgId, new Date(Date.now() + 60_000));

  const [declinedOrder] = await f.adminDb.select().from(orders).where(eq(orders.checkoutId, declineCase.checkoutId));
  assert.match(declinedOrder.attentionReason ?? "", /settlement_declined/);
  const [declinedOpRow] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, declineCase.confirmKey));
  assert.equal(declinedOpRow.state, "unknown");
  assert.equal(declinedOpRow.nextDueAt, null);
  assert.equal(declinedOpRow.lastErrorCode, BRAINTREE_SETTLEMENT_DECLINED_ERROR);

  const queueAfterDecline = (await f.requestRecon(f.shopA.orgId, "?provider=braintree", {
    method: "GET",
    token: f.ownerAKey,
  })).json as unknown as ReconciliationListResponse;
  assert.equal(queueAfterDecline.counts.total, 1);
  assert.equal(queueAfterDecline.counts.reconciling, 0);
  assert.equal(queueAfterDecline.counts.needsManualResolution, 1);
  assert.equal(queueAfterDecline.items[0].operationId, declineCase.opId);
  assert.equal(queueAfterDecline.items[0].state, "needs_manual_resolution");
  assert.equal(queueAfterDecline.items[0].reason, BRAINTREE_SETTLEMENT_DECLINED_ERROR);

  // Subsequent poll does NOT re-poll or clear the escalated settlement_declined item!
  assert.equal(await pollBraintreeTransactions(f.appDb, f.btGateway, f.shopA.orgId, new Date(Date.now() + 10 * 60_000)), 0);

  // Operator closes the escalated item via mark_failed -> queue drops to 0!
  const closeDecline = await f.requestRecon(f.shopA.orgId, `/${declineCase.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Braintree settlement_declined reviewed and closed" }),
  });
  assert.equal(closeDecline.status, 200, closeDecline.text);
  assert.equal(closeDecline.json?.state, "refused");
  assert.equal(closeDecline.json?.resolutionStatus, "resolved");
  assert.equal(closeDecline.json?.resolved, true);
  assert.equal(closeDecline.json?.providerStatus, "declined");
  const queueAfterClose = (await f.requestRecon(f.shopA.orgId, "?provider=braintree", {
    method: "GET",
    token: f.ownerAKey,
  })).json as unknown as ReconciliationListResponse;
  assert.equal(queueAfterClose.counts.total, 0);
  assert.deepEqual(queueAfterClose.items, []);
});

test("PG18: Wave M R1 H2/H3/M2/M3 and bind_candidate correlation guards", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_wave_m_fixes");

  // --- 1. R1 H2 + R1 H3 (Adyen): active-dispatch guard on mark_failed for capture, order_void, void, order_capture + adyenGateway fallback + authRef vs dispatchRef ---
  const [adyenAccount] = await f.adminDb.insert(paymentAccounts).values({
    orgId: f.shopA.orgId,
    id: randomUUIDv7(),
    paymentProvider: "adyen",
    merchantRef: "AdyenTestMerchant",
    authMode: "byok",
    live: false,
    accepting: true,
    chargesEnabled: true,
  }).returning();
  const adyenMerchant = await withOrg(f.shopA.orgId, () => registerMerchantAccount(f.adminDb, f.shopA.orgId, {
    providerAccountId: adyenAccount.id,
    externalRef: "AdyenTestMerchant",
    currency: "CAD",
    isDefault: false,
  }));
  const adyenApp = await createApp(f.appDb, {
    ...f.deps,
    adyenGateway: (db, route) => adyenGateway(
      db,
      route,
      { apiKey: "adyen_test_key", merchantAccount: "AdyenTestMerchant", environment: "test" },
      { clock: () => new Date(f.now()) },
    ),
  });
  async function requestOn(
    targetApp: Awaited<ReturnType<typeof createApp>>,
    orgId: string,
    path: string,
    opts: { method: "GET" | "POST"; token?: string; idempotencyKey?: string; body?: string },
  ) {
    const headers: Record<string, string> = {};
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    if (opts.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    const res = await targetApp.request(`/admin/v1/orgs/${orgId}/payments/reconciliation${path}`, {
      method: opts.method,
      headers,
      body: opts.body,
    });
    const text = await res.clone().text();
    let json: Record<string, unknown> | null = null;
    try { json = JSON.parse(text) as Record<string, unknown>; } catch {}
    return { status: res.status, json, text };
  }

  async function seedAuthorizedAdyenOrder(authPsp: string, email: string) {
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], email);
    const chkId = randomUUID();
    const orderId = randomUUID();
    const orderNum = Math.floor(Math.random() * 900_000) + 1000;
    const at = new Date(f.now());
    const [vRow] = await f.adminDb.select({ productId: variants.productId }).from(variants)
      .where(and(eq(variants.orgId, f.shopA.orgId), eq(variants.id, f.shopA.B.id)));
    await f.adminDb.update(carts).set({ status: "checking_out", version: 2 }).where(eq(carts.id, cart.id));
    await f.adminDb.insert(checkouts).values({
      orgId: f.shopA.orgId,
      id: chkId,
      cartId: cart.id,
      cartVersion: 1,
      status: "completed",
      captureMethod: "manual",
      currency: "CAD",
      subtotalMinor: 2500n,
      totalMinor: 2500n,
      lines: [{
        lineId: randomUUID(),
        variantId: f.shopA.B.id,
        productId: vRow.productId,
        productTitle: "Tee",
        variantTitle: "Large",
        sku: null,
        quantity: 1,
        unitMinor: "2500",
        discountMinor: "0",
        requiresShipping: false,
        attributes: [],
        allocations: [],
      }],
      paymentProvider: "adyen",
      providerAccountId: adyenAccount.id,
      merchantAccountId: adyenMerchant.id,
      providerPaymentId: authPsp,
      expiresAt: new Date(f.now() + 3600_000),
      createdAt: at,
    });
    await f.adminDb.insert(orders).values({
      orgId: f.shopA.orgId,
      id: orderId,
      legacyId: BigInt(orderNum),
      number: orderNum,
      displayName: `#${orderNum}`,
      checkoutId: chkId,
      status: "open",
      financialStatus: "authorized",
      fulfillmentStatus: "unfulfilled",
      captureMethod: "manual",
      currency: "CAD",
      subtotalMinor: 2500n,
      discountMinor: 0n,
      shippingMinor: 0n,
      taxMinor: 0n,
      totalMinor: 2500n,
      authorizedMinor: 2500n,
      capturedMinor: 0n,
      refundedMinor: 0n,
      paymentProvider: "adyen",
      providerAccountId: adyenAccount.id,
      merchantAccountId: adyenMerchant.id,
      providerPaymentId: authPsp,
      providerChargeId: null,
      providerAmountTotalMinor: 2500n,
      email,
      placedAt: at,
      createdAt: at,
      updatedAt: at,
    });
    await f.adminDb.insert(paymentTransactions).values({
      orgId: f.shopA.orgId,
      id: randomUUID(),
      orderId,
      provider: "adyen",
      providerAccountId: adyenAccount.id,
      merchantAccountId: adyenMerchant.id,
      providerPaymentId: authPsp,
      providerObjectId: authPsp,
      kind: "authorization",
      status: "succeeded",
      amountMinor: 2500n,
      currency: "CAD",
      providerCurrency: "CAD",
      providerEventId: `auth:${authPsp}`,
      createdAt: at,
    });
    await f.adminDb.insert(providerEvents).values({
      orgId: f.shopA.orgId,
      provider: "adyen",
      providerAccountId: adyenAccount.id,
      merchantAccountId: adyenMerchant.id,
      eventId: `ev-auth-${authPsp}`,
      type: "AUTHORISATION",
      providerPaymentId: authPsp,
      receivedAt: at,
      payload: {
        live: false,
        eventCode: "AUTHORISATION",
        success: true,
        pspReference: authPsp,
        merchantReference: `ref-${authPsp}`,
        amount: { currency: "CAD", value: 2500 },
        eventDate: at.toISOString(),
        sessionId: null,
      },
    });
    return { orderId, chkId, authPsp, at };
  }

  // Adyen capture & order_capture: mark_failed rejected while capture dispatch is not refused; confirm succeeds once CAPTURE webhook arrives!
  const adyenCap = await seedAuthorizedAdyenOrder("ADYEN_AUTH_CAP_1", "adyen-cap@example.org");
  const adyenOrderCapKey = `order:${adyenCap.orderId}:${randomUUID()}:2500`;
  const adyenCapDispatchKey = createHash("sha256").update([f.shopA.orgId, "order_capture", adyenOrderCapKey, adyenCap.authPsp].join("/")).digest("hex");
  const adyenCapModPsp = "ADYEN_CAP_MOD_1";
  await f.adminDb.insert(providerOperations).values([
    {
      orgId: f.shopA.orgId,
      paymentProvider: "adyen",
      providerAccountId: adyenAccount.id,
      merchantAccountId: adyenMerchant.id,
      operationKey: adyenOrderCapKey,
      operation: "order_capture",
      requestDigest: adyenCapDispatchKey,
      remoteId: adyenCap.authPsp,
      state: "unknown",
      createdAt: adyenCap.at,
      updatedAt: adyenCap.at,
    },
    {
      orgId: f.shopA.orgId,
      paymentProvider: "adyen",
      providerAccountId: adyenAccount.id,
      merchantAccountId: adyenMerchant.id,
      operationKey: adyenCapDispatchKey,
      operation: "capture",
      requestDigest: digest(["adyen", "capture", adyenCapDispatchKey]),
      remoteId: adyenCapModPsp,
      state: "unknown",
      createdAt: adyenCap.at,
      updatedAt: adyenCap.at,
    },
  ]);
  const adyenOrderCapOpId = encodeOperationId({
    kind: "op",
    provider: "adyen",
    providerAccountId: adyenAccount.id,
    merchantAccountId: adyenMerchant.id,
    operationKey: adyenOrderCapKey,
  });
  const adyenCapOpId = encodeOperationId({
    kind: "op",
    provider: "adyen",
    providerAccountId: adyenAccount.id,
    merchantAccountId: adyenMerchant.id,
    operationKey: adyenCapDispatchKey,
  });
  const adyenOrderCapFail = await requestOn(adyenApp, f.shopA.orgId, `/${adyenOrderCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Try failing Adyen order_capture while dispatch unknown" }),
  });
  assert.equal(adyenOrderCapFail.status, 409, adyenOrderCapFail.text);
  assert.match(adyenOrderCapFail.text, /dispatch is still active/i);

  const adyenCapFail = await requestOn(adyenApp, f.shopA.orgId, `/${adyenCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Try failing Adyen capture while dispatch unknown" }),
  });
  assert.equal(adyenCapFail.status, 409, adyenCapFail.text);
  assert.match(adyenCapFail.text, /dispatch is still active/i);

  // Deliver Adyen CAPTURE webhook -> confirm on Adyen capture op (remoteId = modification PSP ref!) settles order cleanly!
  await f.adminDb.insert(providerEvents).values({
    orgId: f.shopA.orgId,
    provider: "adyen",
    providerAccountId: adyenAccount.id,
    merchantAccountId: adyenMerchant.id,
    eventId: `ev-cap-${adyenCapModPsp}`,
    type: "CAPTURE",
    providerPaymentId: adyenCap.authPsp,
    receivedAt: new Date(f.now() + 1000),
    payload: {
      live: false,
      eventCode: "CAPTURE",
      success: true,
      pspReference: adyenCapModPsp,
      originalReference: adyenCap.authPsp,
      merchantReference: `ref-${adyenCap.authPsp}`,
      amount: { currency: "CAD", value: 2500 },
      eventDate: new Date(f.now() + 1000).toISOString(),
      sessionId: null,
    },
  });
  const adyenCapConfirm = await requestOn(adyenApp, f.shopA.orgId, `/${adyenCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Confirm Adyen capture after CAPTURE webhook" }),
  });
  assert.equal(adyenCapConfirm.status, 200, adyenCapConfirm.text);
  assert.equal(adyenCapConfirm.json?.resolved, true);
  assert.equal(adyenCapConfirm.json?.state, "confirmed");
  const [adyenCapOrderAfter] = await f.adminDb.select().from(orders).where(eq(orders.id, adyenCap.orderId));
  assert.equal(adyenCapOrderAfter.financialStatus, "paid");
  assert.equal(adyenCapOrderAfter.providerChargeId, adyenCapModPsp);
  const [adyenCapRowAfter] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, adyenCapDispatchKey));
  assert.equal(adyenCapRowAfter.remoteId, adyenCapModPsp, "Adyen capture remoteId must preserve modification PSP ref");

  // Adyen order_void & void: mark_failed rejected while void dispatch is unknown OR confirmed; succeeds once void dispatch is refused!
  const adyenVoid = await seedAuthorizedAdyenOrder("ADYEN_AUTH_VOID_1", "adyen-void@example.org");
  const adyenOrderVoidKey = `order:${adyenVoid.orderId}:${randomUUID()}:2500`;
  const adyenVoidDispatchKey = createHash("sha256").update([f.shopA.orgId, "order_void", adyenOrderVoidKey, adyenVoid.authPsp].join("/")).digest("hex");
  const adyenVoidModPsp = "ADYEN_VOID_MOD_1";
  await f.adminDb.insert(providerOperations).values([
    {
      orgId: f.shopA.orgId,
      paymentProvider: "adyen",
      providerAccountId: adyenAccount.id,
      merchantAccountId: adyenMerchant.id,
      operationKey: adyenOrderVoidKey,
      operation: "order_void",
      requestDigest: adyenVoidDispatchKey,
      remoteId: adyenVoid.authPsp,
      state: "unknown",
      createdAt: adyenVoid.at,
      updatedAt: adyenVoid.at,
    },
    {
      orgId: f.shopA.orgId,
      paymentProvider: "adyen",
      providerAccountId: adyenAccount.id,
      merchantAccountId: adyenMerchant.id,
      operationKey: adyenVoidDispatchKey,
      operation: "void",
      requestDigest: digest(["adyen", "void", adyenVoidDispatchKey]),
      remoteId: adyenVoidModPsp,
      state: "unknown",
      createdAt: adyenVoid.at,
      updatedAt: adyenVoid.at,
    },
  ]);
  const adyenOrderVoidOpId = encodeOperationId({
    kind: "op",
    provider: "adyen",
    providerAccountId: adyenAccount.id,
    merchantAccountId: adyenMerchant.id,
    operationKey: adyenOrderVoidKey,
  });
  const adyenVoidOpId = encodeOperationId({
    kind: "op",
    provider: "adyen",
    providerAccountId: adyenAccount.id,
    merchantAccountId: adyenMerchant.id,
    operationKey: adyenVoidDispatchKey,
  });

  const adyenVoidFailWhileUnknown = await requestOn(adyenApp, f.shopA.orgId, `/${adyenVoidOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Try failing Adyen void while unknown" }),
  });
  assert.equal(adyenVoidFailWhileUnknown.status, 409, adyenVoidFailWhileUnknown.text);
  assert.match(adyenVoidFailWhileUnknown.text, /dispatch is still active/i);

  const adyenOrderVoidFailWhileUnknown = await requestOn(adyenApp, f.shopA.orgId, `/${adyenOrderVoidOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Try failing Adyen order_void while void unknown" }),
  });
  assert.equal(adyenOrderVoidFailWhileUnknown.status, 409, adyenOrderVoidFailWhileUnknown.text);
  assert.match(adyenOrderVoidFailWhileUnknown.text, /dispatch is still active/i);

  // Even when void dispatch received async HTTP 200 (state="confirmed"), order_void mark_failed MUST still be rejected!
  await f.adminDb.update(providerOperations).set({ state: "confirmed" })
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, adyenVoidDispatchKey)));
  const adyenOrderVoidFailWhileConfirmed = await requestOn(adyenApp, f.shopA.orgId, `/${adyenOrderVoidOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Try failing Adyen order_void while void confirmed async" }),
  });
  assert.equal(adyenOrderVoidFailWhileConfirmed.status, 409, adyenOrderVoidFailWhileConfirmed.text);
  assert.match(adyenOrderVoidFailWhileConfirmed.text, /dispatch is still active/i);

  // Once Adyen void dispatch is explicitly refused, order_void mark_failed succeeds cleanly!
  await f.adminDb.update(providerOperations).set({ state: "refused" })
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, adyenVoidDispatchKey)));
  const adyenOrderVoidFailWhenRefused = await requestOn(adyenApp, f.shopA.orgId, `/${adyenOrderVoidOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Adyen void dispatch refused" }),
  });
  assert.equal(adyenOrderVoidFailWhenRefused.status, 200, adyenOrderVoidFailWhenRefused.text);
  assert.equal(adyenOrderVoidFailWhenRefused.json?.state, "refused");
  assert.equal(adyenOrderVoidFailWhenRefused.json?.resolved, true);
  assert.equal(adyenOrderVoidFailWhenRefused.json?.providerStatus, "authorized");

  // --- 2. R1 H3 (PayPal): capture op with remoteId = "C..." (paypal_capture_pending) on unsettled manual-capture order ---
  const ppGw = f.makePayPalGateway();
  const ppCart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], "pp-cap-pend@example.org");
  const ppChkId = randomUUID();
  const ppAt = new Date(f.now());
  const [ppVRow] = await f.adminDb.select({ productId: variants.productId }).from(variants)
    .where(and(eq(variants.orgId, f.shopA.orgId), eq(variants.id, f.shopA.B.id)));
  const [ppCurLevel] = await f.adminDb.select().from(inventoryLevels).where(and(
    eq(inventoryLevels.orgId, f.shopA.orgId),
    eq(inventoryLevels.variantId, f.shopA.B.id),
    eq(inventoryLevels.locationId, f.shopA.locationId),
  ));
  await f.adminDb.update(carts).set({ status: "checking_out", version: 2 }).where(eq(carts.id, ppCart.id));
  await f.adminDb.insert(checkouts).values({
    orgId: f.shopA.orgId,
    id: ppChkId,
    cartId: ppCart.id,
    cartVersion: 1,
    status: "open",
    captureMethod: "manual",
    currency: "CAD",
    subtotalMinor: 2500n,
    totalMinor: 2500n,
    lines: [{
      lineId: randomUUID(),
      variantId: f.shopA.B.id,
      productId: ppVRow.productId,
      productTitle: "Tee",
      variantTitle: "Large",
      sku: null,
      quantity: 1,
      unitMinor: "2500",
      discountMinor: "0",
      requiresShipping: false,
      attributes: [],
      allocations: [],
    }],
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    expiresAt: new Date(f.now() + 3600_000),
    createdAt: ppAt,
  });
  await f.adminDb.insert(inventoryReservations).values({
    orgId: f.shopA.orgId,
    id: randomUUID(),
    checkoutId: ppChkId,
    variantId: f.shopA.B.id,
    locationId: f.shopA.locationId,
    quantity: 1,
    status: "active",
    expiresAt: new Date(f.now() + 3600_000),
    createdAt: ppAt,
  });
  await f.adminDb.update(inventoryLevels).set({
    reserved: ppCurLevel.reserved + 1,
  }).where(and(
    eq(inventoryLevels.orgId, f.shopA.orgId),
    eq(inventoryLevels.variantId, f.shopA.B.id),
    eq(inventoryLevels.locationId, f.shopA.locationId),
  ));
  const ppSess = await ppGw.createSession({
    key: `pp-cap-pend-sess-${ppChkId}`,
    checkoutId: ppChkId,
    snapshotId: ppChkId,
    method: "paypal",
    capture: "manual",
    amount: { currency: "CAD", minor: 2500n },
    returnUrl: "https://shop.example/return",
    shippingRequired: false,
  }, call);
  assert.ok(ppSess.ok);
  await f.adminDb.update(checkouts).set({ providerSessionId: ppSess.value.id }).where(eq(checkouts.id, ppChkId));
  f.fakePayPal.approve(ppSess.value.id);
  const ppAuth = await ppGw.confirm({ key: `pp-cap-pend-conf-${ppChkId}`, sessionId: ppSess.value.id, token: ppSess.value.id }, call);
  assert.ok(ppAuth.ok && ppAuth.value.state === "authorized" && ppAuth.value.paymentId);
  await f.adminDb.transaction(tx => applyGatewayCheckout(tx, f.ppRoute, ppAuth.value, ppAt, { shippingVerified: true }));
  const [ppOrder] = await f.adminDb.select().from(orders).where(eq(orders.checkoutId, ppChkId));
  assert.ok(ppOrder && ppOrder.financialStatus === "authorized" && ppOrder.providerChargeId === null);

  const ppCapOpKey = `pp-cap-pend-${randomUUID()}`;
  f.fakePayPal.nextCaptureStatus = "PENDING";
  const ppPendCap = await ppGw.capture({
    key: ppCapOpKey,
    paymentId: ppAuth.value.paymentId,
    amount: { currency: "CAD", minor: 2500n },
  }, call);
  assert.ok(ppPendCap.ok && ppPendCap.value.state === "processing" && ppPendCap.value.chargeId);
  const ppCapId = ppPendCap.value.chargeId;
  const [ppCapOpRow] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operationKey, ppCapOpKey),
  ));
  assert.equal(ppCapOpRow.state, "unknown");
  assert.equal(ppCapOpRow.remoteId, ppCapId);
  assert.equal(ppCapOpRow.lastErrorCode, PAYPAL_CAPTURE_PENDING_ERROR);

  const ppCapReconId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ppCapOpKey,
  });
  // While PayPal capture is still PENDING: both confirm and mark_failed MUST return 409!
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${ppCapReconId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Still pending at PayPal" }),
  })).status, 409);
  assert.equal((await f.requestRecon(f.shopA.orgId, `/${ppCapReconId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "mark_failed", reason: "Must not mark pending PayPal capture failed" }),
  })).status, 409);

  // Capture settles to COMPLETED -> confirm on PayPal capture op (remoteId = CAP-...) confirms & settles order cleanly!
  f.fakePayPal.captures.get(ppCapId)!.status = "COMPLETED";
  const ppCapConfirmRes = await f.requestRecon(f.shopA.orgId, `/${ppCapReconId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "PayPal capture COMPLETED" }),
  });
  assert.equal(ppCapConfirmRes.status, 200, ppCapConfirmRes.text);
  assert.equal(ppCapConfirmRes.json?.resolved, true);
  assert.equal(ppCapConfirmRes.json?.state, "confirmed");
  assert.equal(ppCapConfirmRes.json?.resolutionStatus, "resolved");
  assert.equal(ppCapConfirmRes.json?.providerStatus, "paid");
  assert.equal(ppCapConfirmRes.json?.providerReferenceId, ppCapId);
  assert.equal(ppCapConfirmRes.json?.nextDueAt, null);
  const [ppOrderAfter] = await f.adminDb.select().from(orders).where(eq(orders.id, ppOrder.id));
  assert.equal(ppOrderAfter.financialStatus, "paid");
  assert.equal(ppOrderAfter.capturedMinor, 2500n);
  assert.equal(ppOrderAfter.providerChargeId, ppCapId);

  // --- 3. R1 M2 (NMI/Authorize.Net): capture nextDueAt stays null when settlementPending=true ---
  const [nmiAccount] = await f.adminDb.insert(paymentAccounts).values({
    orgId: f.shopA.orgId,
    id: randomUUIDv7(),
    paymentProvider: "nmi",
    merchantRef: "nmi_m2_acct",
    authMode: "byok",
    live: false,
    accepting: true,
    chargesEnabled: true,
  }).returning();
  const nmiMerchant = await withOrg(f.shopA.orgId, () => registerMerchantAccount(f.adminDb, f.shopA.orgId, {
    providerAccountId: nmiAccount.id,
    externalRef: "nmi_m2_merch",
    currency: "CAD",
    isDefault: false,
  }));
  const nmiAt = new Date(f.now());
  const nmiOrderId = randomUUID();
  const nmiOrderNum = Math.floor(Math.random() * 900_000) + 1000;
  const nmiPayId = `nmi_tx_${randomUUID().slice(0, 8)}`;
  await f.adminDb.insert(orders).values({
    orgId: f.shopA.orgId,
    id: nmiOrderId,
    legacyId: BigInt(nmiOrderNum),
    number: nmiOrderNum,
    displayName: `#${nmiOrderNum}`,
    status: "open",
    financialStatus: "authorized",
    fulfillmentStatus: "unfulfilled",
    captureMethod: "manual",
    currency: "CAD",
    subtotalMinor: 2500n,
    discountMinor: 0n,
    shippingMinor: 0n,
    taxMinor: 0n,
    totalMinor: 2500n,
    authorizedMinor: 2500n,
    capturedMinor: 0n,
    refundedMinor: 0n,
    paymentProvider: "nmi",
    providerAccountId: nmiAccount.id,
    merchantAccountId: nmiMerchant.id,
    providerPaymentId: nmiPayId,
    providerChargeId: null,
    providerAmountTotalMinor: 2500n,
    email: "nmi-m2@example.org",
    placedAt: nmiAt,
    createdAt: nmiAt,
    updatedAt: nmiAt,
  });
  await f.adminDb.insert(paymentTransactions).values({
    orgId: f.shopA.orgId,
    id: randomUUID(),
    orderId: nmiOrderId,
    provider: "nmi",
    providerAccountId: nmiAccount.id,
    merchantAccountId: nmiMerchant.id,
    providerPaymentId: nmiPayId,
    providerObjectId: nmiPayId,
    kind: "authorization",
    status: "succeeded",
    amountMinor: 2500n,
    currency: "CAD",
    providerCurrency: "CAD",
    providerEventId: `auth:${nmiPayId}`,
    createdAt: nmiAt,
  });
  const nmiOrderCapKey = `order:${nmiOrderId}:${randomUUID()}:2500`;
  const nmiCapKey = createHash("sha256").update([f.shopA.orgId, "order_capture", nmiOrderCapKey, nmiPayId].join("/")).digest("hex");
  await f.adminDb.insert(providerOperations).values([
    {
      orgId: f.shopA.orgId,
      paymentProvider: "nmi",
      providerAccountId: nmiAccount.id,
      merchantAccountId: nmiMerchant.id,
      operationKey: nmiOrderCapKey,
      operation: "order_capture",
      requestDigest: nmiCapKey,
      remoteId: nmiPayId,
      state: "unknown",
      createdAt: nmiAt,
      updatedAt: nmiAt,
    },
    {
      orgId: f.shopA.orgId,
      paymentProvider: "nmi",
      providerAccountId: nmiAccount.id,
      merchantAccountId: nmiMerchant.id,
      operationKey: nmiCapKey,
      operation: "capture",
      requestDigest: digest(["nmi", "capture", nmiCapKey]),
      remoteId: nmiPayId,
      state: "unknown",
      nextDueAt: new Date(f.now() + 60_000),
      createdAt: nmiAt,
      updatedAt: nmiAt,
    },
  ]);
  let nmiCapturePolled = false;
  const nmiRoute = {
    orgId: f.shopA.orgId,
    paymentProvider: "nmi" as const,
    accountId: nmiAccount.id,
    merchantAccountId: nmiMerchant.id,
    live: false,
  };
  const nmiStubGw = {
    route: nmiRoute,
    async retrievePayment(id: string) {
      return {
        ok: true as const,
        value: {
          checkoutId: "",
          sessionId: null,
          paymentId: id,
          chargeId: id,
          amount: { currency: "CAD", minor: 2500n },
          state: "paid" as const,
          settlementPending: true,
        },
      };
    },
    async findOperation(key: string) {
      if (key === nmiCapKey) nmiCapturePolled = true;
      return { ok: true as const, value: null };
    },
  } as unknown as PaymentGatewayPort;
  f.registerGatewayOverride(nmiMerchant.id, nmiStubGw);
  const nmiCapOpId = encodeOperationId({
    kind: "op",
    provider: "nmi",
    providerAccountId: nmiAccount.id,
    merchantAccountId: nmiMerchant.id,
    operationKey: nmiCapKey,
  });
  const nmiConfirmRes = await f.requestRecon(f.shopA.orgId, `/${nmiCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "NMI capture accepted into batch (pendingsettlement)" }),
  });
  f.registerGatewayOverride(nmiMerchant.id, null);
  assert.equal(nmiConfirmRes.status, 200, nmiConfirmRes.text);
  assert.equal(nmiConfirmRes.json?.resolved, true);
  assert.equal(nmiConfirmRes.json?.state, "confirmed");
  assert.equal(nmiConfirmRes.json?.resolutionStatus, "resolved");
  assert.equal(nmiConfirmRes.json?.nextDueAt, null);
  const [nmiCapAfter] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, nmiCapKey));
  const [nmiOrderCapAfter] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, nmiOrderCapKey));
  assert.equal(nmiCapAfter.state, "confirmed");
  assert.equal(nmiCapAfter.nextDueAt, null, "R1 M2: confirmed NMI capture must keep nextDueAt=null even when settlementPending=true");
  assert.equal(nmiOrderCapAfter.state, "confirmed");
  assert.equal(nmiOrderCapAfter.nextDueAt, null);
  await pollGatewayOperations(f.appDb, nmiStubGw, new Date(f.now() + 10 * 60_000), () => false);
  assert.equal(nmiCapturePolled, false, "R1 M2: pollGatewayOperations must never wake on confirmed capture op");
  const [nmiCapAfterPoll] = await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, nmiCapKey));
  assert.equal(nmiCapAfterPoll.lastErrorCode, null);

  // --- 4. R1 M3 (Stripe BYOK): resolveGateway constructs StripeGatewayAdapter from deps.stripe instead of 503 ---
  const stripeByokIntents = new Map<string, {
    id: string;
    status: "succeeded" | "canceled";
    amount: number;
    amount_received: number;
    amount_capturable: number;
    currency: string;
    checkoutId: string;
    latest_charge: string | null;
  }>();
  const fakeStripe = new FakeStripe();
  fakeStripe.retrievePaymentIntent = async (id: string) => {
    const intent = stripeByokIntents.get(id);
    if (!intent) throw Object.assign(new Error("Not found"), { type: "StripeInvalidRequestError", statusCode: 404 });
    return {
      id: intent.id,
      status: intent.status,
      customer: null,
      payment_method: null,
      last_payment_error: null,
      livemode: false,
      metadata: { org_id: f.shopA.orgId, checkout_id: intent.checkoutId },
      amount: intent.amount,
      amount_received: intent.amount_received,
      amount_capturable: intent.amount_capturable,
      currency: intent.currency,
      latest_charge: intent.latest_charge,
      created: Math.floor(f.now() / 1000),
    };
  };
  const stripeByokApp = await createApp(f.appDb, {
    ...f.deps,
    stripe: fakeStripe,
  });

  async function seedStripeByokManualOrder(opType: "order_capture" | "order_void", piStatus: "succeeded" | "canceled") {
    const chkId = randomUUID();
    const orderId = randomUUID();
    const orderNum = Math.floor(Math.random() * 900_000) + 1000;
    const piId = `pi_byok_${randomUUID().slice(0, 8)}`;
    const at = new Date(f.now());
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], `byok-${opType}@example.org`);
    const [vRow] = await f.adminDb.select({ productId: variants.productId }).from(variants)
      .where(and(eq(variants.orgId, f.shopA.orgId), eq(variants.id, f.shopA.B.id)));
    await f.adminDb.update(carts).set({ status: "checking_out", version: 2 }).where(eq(carts.id, cart.id));
    await f.adminDb.insert(checkouts).values({
      orgId: f.shopA.orgId,
      id: chkId,
      cartId: cart.id,
      cartVersion: 1,
      status: "completed",
      captureMethod: "manual",
      currency: "CAD",
      subtotalMinor: 2500n,
      totalMinor: 2500n,
      lines: [{
        lineId: randomUUID(),
        variantId: f.shopA.B.id,
        productId: vRow.productId,
        productTitle: "Tee",
        variantTitle: "Large",
        sku: null,
        quantity: 1,
        unitMinor: "2500",
        discountMinor: "0",
        requiresShipping: false,
        attributes: [],
        allocations: [],
      }],
      paymentProvider: "stripe",
      providerAccountId: f.stripeAccount.id,
      merchantAccountId: f.stripeMerchant.id,
      providerPaymentId: piId,
      expiresAt: new Date(f.now() + 3600_000),
      createdAt: at,
    });
    await f.adminDb.insert(orders).values({
      orgId: f.shopA.orgId,
      id: orderId,
      legacyId: BigInt(orderNum),
      number: orderNum,
      displayName: `#${orderNum}`,
      checkoutId: chkId,
      status: "open",
      financialStatus: "authorized",
      fulfillmentStatus: "unfulfilled",
      captureMethod: "manual",
      currency: "CAD",
      subtotalMinor: 2500n,
      discountMinor: 0n,
      shippingMinor: 0n,
      taxMinor: 0n,
      totalMinor: 2500n,
      authorizedMinor: 2500n,
      capturedMinor: 0n,
      refundedMinor: 0n,
      paymentProvider: "stripe",
      providerAccountId: f.stripeAccount.id,
      merchantAccountId: f.stripeMerchant.id,
      providerSessionId: `cs_byok_${orderId.slice(0, 8)}`,
      providerPaymentId: piId,
      providerChargeId: null,
      providerAmountTotalMinor: 2500n,
      stripeAmountTotalMinor: 2500n,
      stripeCheckoutSessionId: `cs_byok_${orderId.slice(0, 8)}`,
      stripePaymentIntentId: piId,
      email: `byok-${opType}@example.org`,
      placedAt: at,
      createdAt: at,
      updatedAt: at,
    });
    await f.adminDb.insert(paymentTransactions).values({
      orgId: f.shopA.orgId,
      id: randomUUID(),
      orderId,
      provider: "stripe",
      providerAccountId: f.stripeAccount.id,
      merchantAccountId: f.stripeMerchant.id,
      providerPaymentId: piId,
      providerObjectId: piId,
      stripeObjectId: piId,
      kind: "authorization",
      status: "succeeded",
      amountMinor: 2500n,
      currency: "CAD",
      providerCurrency: "CAD",
      providerEventId: `auth:${piId}`,
      createdAt: at,
    });
    const opKey = `order:${orderId}:${randomUUID()}:2500`;
    const opDigest = createHash("sha256").update([f.shopA.orgId, opType, opKey, piId].join("/")).digest("hex");
    await f.adminDb.insert(providerOperations).values({
      orgId: f.shopA.orgId,
      paymentProvider: "stripe",
      providerAccountId: f.stripeAccount.id,
      merchantAccountId: f.stripeMerchant.id,
      operationKey: opKey,
      operation: opType,
      requestDigest: opDigest,
      remoteId: piId,
      state: "unknown",
      createdAt: at,
      updatedAt: at,
    });
    stripeByokIntents.set(piId, {
      id: piId,
      status: piStatus,
      amount: 2500,
      amount_received: piStatus === "succeeded" ? 2500 : 0,
      amount_capturable: 0,
      currency: "cad",
      checkoutId: chkId,
      latest_charge: piStatus === "succeeded" ? `ch_${piId.slice(3)}` : null,
    });
    const opId = encodeOperationId({
      kind: "op",
      provider: "stripe",
      providerAccountId: f.stripeAccount.id,
      merchantAccountId: f.stripeMerchant.id,
      operationKey: opKey,
    });
    return { orderId, piId, opId };
  }

  const stripeCap = await seedStripeByokManualOrder("order_capture", "succeeded");
  const stripeCapRes = await requestOn(stripeByokApp, f.shopA.orgId, `/${stripeCap.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Verify Stripe BYOK order_capture reconciliation" }),
  });
  assert.equal(stripeCapRes.status, 200, stripeCapRes.text);
  assert.equal(stripeCapRes.json?.resolved, true);
  assert.equal(stripeCapRes.json?.state, "confirmed");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, stripeCap.orderId)))[0].financialStatus, "paid");

  const stripeVoid = await seedStripeByokManualOrder("order_void", "canceled");
  const stripeVoidRes = await requestOn(stripeByokApp, f.shopA.orgId, `/${stripeVoid.opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Verify Stripe BYOK order_void reconciliation" }),
  });
  assert.equal(stripeVoidRes.status, 200, stripeVoidRes.text);
  assert.equal(stripeVoidRes.json?.resolved, true);
  assert.equal(stripeVoidRes.json?.state, "confirmed");
  assert.equal(stripeVoidRes.json?.providerStatus, "voided");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, stripeVoid.orderId)))[0].financialStatus, "voided");

  // --- 5. Bonus guard: bind_candidate rejects explicit mismatched correlation tags on PayPal & Braintree ---
  const tokRes = await f.fakePayPal.fetch("https://api-m.sandbox.paypal.com/v1/oauth2/token", {
    method: "POST",
    headers: { authorization: "Basic " + Buffer.from("platform:test-only").toString("base64"), "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const ppToken = (await tokRes.json() as { access_token: string }).access_token;
  const ppAssertion = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") + "."
    + Buffer.from(JSON.stringify({ iss: "platform", payer_id: "PP_RECON_SELLER" })).toString("base64url") + ".";

  const ppBindOrder = await f.placePayPalOrder(2500n);
  const ppBindOpKey = randomUUID();
  const ppOtherRefundKey = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: ppBindOpKey,
    orderId: ppBindOrder.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppBindOrder.paymentId,
    status: "pending",
    amountMinor: 500n,
    createdAt: new Date(f.now()),
  });
  f.fakePayPal.fault("503", /\/refund$/);
  assert.equal((await f.makePayPalGateway().refund({ key: ppBindOpKey, paymentId: ppBindOrder.captureId, amount: { currency: "CAD", minor: 500n } }, call)).ok, false);
  const ppForeignTaggedRes = await f.fakePayPal.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${ppBindOrder.captureId}/refund`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ppToken}`,
      "paypal-auth-assertion": ppAssertion,
      "paypal-request-id": "pp-foreign-tag-" + randomUUID(),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      amount: { currency_code: "CAD", value: "5.00" },
      custom_id: paypalRefundAttemptCustomId(ppOtherRefundKey, 1),
    }),
  });
  assert.equal(ppForeignTaggedRes.status, 201);
  const ppForeignTagged = await ppForeignTaggedRes.json() as { id: string };
  const ppOwnTaggedRes = await f.fakePayPal.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${ppBindOrder.captureId}/refund`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ppToken}`,
      "paypal-auth-assertion": ppAssertion,
      "paypal-request-id": "pp-own-tag-" + randomUUID(),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      amount: { currency_code: "CAD", value: "5.00" },
      custom_id: paypalRefundAttemptCustomId(ppBindOpKey, 1),
    }),
  });
  assert.equal(ppOwnTaggedRes.status, 201);
  const ppOwnTagged = await ppOwnTaggedRes.json() as { id: string };

  const ppBindOpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ppBindOpKey,
  });
  const ppRejectForeignBind = await f.requestRecon(f.shopA.orgId, `/${ppBindOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: ppForeignTagged.id,
      reason: "Attempt binding another refund's tagged PayPal credit",
    }),
  });
  assert.equal(ppRejectForeignBind.status, 409, ppRejectForeignBind.text);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, ppBindOrder.orderId)))[0].refundedMinor, 0n);

  const ppAcceptOwnBind = await f.requestRecon(f.shopA.orgId, `/${ppBindOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: ppOwnTagged.id,
      reason: "Bind matching tagged PayPal refund",
    }),
  });
  assert.equal(ppAcceptOwnBind.status, 200, ppAcceptOwnBind.text);
  assert.equal(ppAcceptOwnBind.json?.providerReferenceId, ppOwnTagged.id);

  // Braintree: bind_candidate refuses candidate with another local refund's orderId tag, allows own tag!
  const btBindOrder = await f.placeBraintreeOrder(2500n);
  const btBindOpKey = randomUUID();
  const btOtherRefundKey = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: btBindOpKey,
    orderId: btBindOrder.orderId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    providerPaymentId: btBindOrder.paymentId,
    status: "pending",
    amountMinor: 500n,
    createdAt: new Date(f.now()),
  });
  f.fakeBraintree.timeoutNext = true;
  assert.equal((await f.btGateway.refund({ key: btBindOpKey, paymentId: btBindOrder.paymentId, amount: { currency: "CAD", minor: 500n } }, call)).ok, false);
  const btForeignTagged = (await f.fakeBraintree.transaction.refund(btBindOrder.paymentId, {
    amount: "5.00",
    orderId: braintreeRefundOrderId(btOtherRefundKey),
  })).transaction!;
  f.fakeBraintree.settle(btForeignTagged.id);
  const btOwnTagged = (await f.fakeBraintree.transaction.refund(btBindOrder.paymentId, {
    amount: "5.00",
    orderId: braintreeRefundOrderId(btBindOpKey),
  })).transaction!;
  f.fakeBraintree.settle(btOwnTagged.id);

  const btBindOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: btBindOpKey,
  });
  const btRejectForeignBind = await f.requestRecon(f.shopA.orgId, `/${btBindOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: btForeignTagged.id,
      reason: "Attempt binding another refund's tagged Braintree credit",
    }),
  });
  assert.equal(btRejectForeignBind.status, 409, btRejectForeignBind.text);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, btBindOrder.orderId)))[0].refundedMinor, 0n);

  const btAcceptOwnBind = await f.requestRecon(f.shopA.orgId, `/${btBindOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: btOwnTagged.id,
      reason: "Bind matching tagged Braintree refund",
    }),
  });
  assert.equal(btAcceptOwnBind.status, 200, btAcceptOwnBind.text);
  assert.equal(btAcceptOwnBind.json?.providerReferenceId, btOwnTagged.id);
});

test("PG18: P1-11 manual confirmation revalidates target attemptFence, target/paired active leases, and late sibling manual dispatches", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_p11_manual_confirm_fences");

  async function seedManualAuthCapture(email: string) {
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], email);
    const checkoutId = randomUUID();
    const createdAt = new Date(f.now());
    const totalMinor = 2500n;
    const [variantRow] = await f.adminDb.select({ productId: variants.productId }).from(variants)
      .where(and(eq(variants.orgId, f.shopA.orgId), eq(variants.id, f.shopA.B.id)));
    const [curLevel] = await f.adminDb.select().from(inventoryLevels).where(and(
      eq(inventoryLevels.orgId, f.shopA.orgId),
      eq(inventoryLevels.variantId, f.shopA.B.id),
      eq(inventoryLevels.locationId, f.shopA.locationId),
    ));
    await f.adminDb.update(carts).set({ status: "checking_out", version: 2 }).where(eq(carts.id, cart.id));
    await f.adminDb.insert(checkouts).values({
      orgId: f.shopA.orgId,
      id: checkoutId,
      cartId: cart.id,
      cartVersion: 1,
      status: "open",
      captureMethod: "manual",
      currency: "CAD",
      subtotalMinor: totalMinor,
      totalMinor,
      lines: [{
        lineId: randomUUID(),
        variantId: f.shopA.B.id,
        productId: variantRow.productId,
        productTitle: "Tee",
        variantTitle: "Large",
        sku: null,
        quantity: 1,
        unitMinor: String(totalMinor),
        discountMinor: "0",
        requiresShipping: true,
        attributes: [],
        allocations: [],
      }],
      paymentProvider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      expiresAt: new Date(f.now() + 3600_000),
      createdAt,
    });
    await f.adminDb.insert(inventoryReservations).values({
      orgId: f.shopA.orgId,
      id: randomUUID(),
      checkoutId,
      variantId: f.shopA.B.id,
      locationId: f.shopA.locationId,
      quantity: 1,
      status: "active",
      expiresAt: new Date(f.now() + 3600_000),
      createdAt,
    });
    await f.adminDb.update(inventoryLevels).set({ reserved: curLevel.reserved + 1 }).where(and(
      eq(inventoryLevels.orgId, f.shopA.orgId),
      eq(inventoryLevels.variantId, f.shopA.B.id),
      eq(inventoryLevels.locationId, f.shopA.locationId),
    ));

    const sess = await f.btGateway.createSession({
      key: `bt-p11-sess-${checkoutId}`,
      checkoutId,
      snapshotId: checkoutId,
      method: "embedded",
      capture: "manual",
      amount: { currency: "CAD", minor: totalMinor },
      returnUrl: "https://shop.example/return",
    }, call);
    assert.ok(sess.ok);
    const auth = await f.btGateway.confirm({
      key: `bt-p11-conf-${checkoutId}`,
      sessionId: sess.value.id,
      token: f.fakeBraintree.nonce("card"),
    }, call);
    assert.ok(auth.ok && auth.value.paymentId && auth.value.state === "authorized");
    await settleBraintreeCheckout(f.adminDb, f.btRoute, auth.value, createdAt);
    const [order] = await f.adminDb.select().from(orders).where(eq(orders.checkoutId, checkoutId));
    assert.ok(order);

    f.fakeBraintree.timeoutNext = true;
    await assert.rejects(
      withOrg(f.shopA.orgId, () => captureAuthorizedOrder(f.appDb, f.shopA.orgId, order.id, {
        requestId: randomUUID(),
        actor: "owner",
        checkout: f.deps,
        now: new Date(f.now()),
      })),
      /pending reconciliation/,
    );
    const [orderCapOp] = await f.adminDb.select().from(providerOperations).where(and(
      eq(providerOperations.orgId, f.shopA.orgId),
      eq(providerOperations.operation, "order_capture"),
      eq(providerOperations.remoteId, auth.value.paymentId),
    ));
    const [provCapOp] = await f.adminDb.select().from(providerOperations).where(and(
      eq(providerOperations.orgId, f.shopA.orgId),
      eq(providerOperations.operation, "capture"),
      eq(providerOperations.operationKey, orderCapOp.requestDigest),
    ));
    assert.ok(orderCapOp && provCapOp);

    const submitted = await f.fakeBraintree.transaction.submitForSettlement(auth.value.paymentId, "25.00");
    assert.equal(submitted.success, true);

    const orderCapOpId = encodeOperationId({
      kind: "op",
      provider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      operationKey: orderCapOp.operationKey,
    });
    return { order, paymentId: auth.value.paymentId, orderCapOp, provCapOp, orderCapOpId };
  }

  const c = await seedManualAuthCapture("p11-manual-confirm@example.org");
  const origRetrieve = f.btGateway.retrievePayment.bind(f.btGateway);

  // (a) Target attemptFence advances between provider observation and locked confirm -> 409, not confirmed!
  let injected = false;
  f.registerGatewayOverride(f.btRoute.merchantAccountId, {
    ...f.btGateway,
    retrievePayment: async (id: string, opts: Parameters<PaymentGatewayPort["retrievePayment"]>[1]) => {
      const res = await origRetrieve(id, opts);
      if (!injected) {
        injected = true;
        await f.adminDb.update(providerOperations)
          .set({ attemptFence: c.orderCapOp.attemptFence + 1 })
          .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, c.orderCapOp.operationKey)));
      }
      return res;
    },
  } as unknown as PaymentGatewayPort);
  const fenceReject = await f.requestRecon(f.shopA.orgId, `/${c.orderCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Confirm while target attemptFence moved" }),
  });
  f.registerGatewayOverride(f.btRoute.merchantAccountId, null);
  assert.equal(fenceReject.status, 409, fenceReject.text);
  assert.match(fenceReject.text, /attempt changed/i);
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, c.orderCapOp.operationKey)))[0].state, "unknown");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, c.order.id)))[0].financialStatus, "authorized");

  // (b1) Target op gains a live leaseUntil between provider observation and locked confirm -> 409!
  injected = false;
  f.registerGatewayOverride(f.btRoute.merchantAccountId, {
    ...f.btGateway,
    retrievePayment: async (id: string, opts: Parameters<PaymentGatewayPort["retrievePayment"]>[1]) => {
      const res = await origRetrieve(id, opts);
      if (!injected) {
        injected = true;
        await f.adminDb.update(providerOperations)
          .set({ state: "sent", leaseUntil: new Date(Date.now() + 300_000) })
          .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, c.orderCapOp.operationKey)));
      }
      return res;
    },
  } as unknown as PaymentGatewayPort);
  const targetLeaseReject = await f.requestRecon(f.shopA.orgId, `/${c.orderCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Confirm while target op gained live lease" }),
  });
  f.registerGatewayOverride(f.btRoute.merchantAccountId, null);
  assert.equal(targetLeaseReject.status, 409, targetLeaseReject.text);
  assert.match(targetLeaseReject.text, /active lease/i);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, c.order.id)))[0].financialStatus, "authorized");
  await f.adminDb.update(providerOperations)
    .set({ state: "unknown", leaseUntil: null })
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, c.orderCapOp.operationKey)));

  // (b2) Paired manual capture op gains a live leaseUntil between provider observation and locked confirm -> 409!
  injected = false;
  f.registerGatewayOverride(f.btRoute.merchantAccountId, {
    ...f.btGateway,
    retrievePayment: async (id: string, opts: Parameters<PaymentGatewayPort["retrievePayment"]>[1]) => {
      const res = await origRetrieve(id, opts);
      if (!injected) {
        injected = true;
        await f.adminDb.update(providerOperations)
          .set({ state: "sent", leaseUntil: new Date(Date.now() + 300_000) })
          .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, c.provCapOp.operationKey)));
      }
      return res;
    },
  } as unknown as PaymentGatewayPort);
  const pairedLeaseReject = await f.requestRecon(f.shopA.orgId, `/${c.orderCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Confirm while paired capture op gained live lease" }),
  });
  f.registerGatewayOverride(f.btRoute.merchantAccountId, null);
  assert.equal(pairedLeaseReject.status, 409, pairedLeaseReject.text);
  assert.match(pairedLeaseReject.text, /active lease/i);
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, c.orderCapOp.operationKey)))[0].state, "unknown");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, c.order.id)))[0].financialStatus, "authorized");
  await f.adminDb.update(providerOperations)
    .set({ state: "unknown", leaseUntil: null })
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, c.provCapOp.operationKey)));

  // (c) Late sibling manual dispatch (order:<id>:...) appears between provider observation and locked confirm -> 409!
  const lateSiblingKey = `order:${c.order.id}:${randomUUID()}:2500`;
  injected = false;
  f.registerGatewayOverride(f.btRoute.merchantAccountId, {
    ...f.btGateway,
    retrievePayment: async (id: string, opts: Parameters<PaymentGatewayPort["retrievePayment"]>[1]) => {
      const res = await origRetrieve(id, opts);
      if (!injected) {
        injected = true;
        const at = new Date(f.now());
        await f.adminDb.insert(providerOperations).values({
          orgId: f.shopA.orgId,
          paymentProvider: "braintree",
          providerAccountId: f.btRoute.accountId,
          merchantAccountId: f.btRoute.merchantAccountId,
          operationKey: lateSiblingKey,
          operation: "order_capture",
          requestDigest: digest(["late-sibling", lateSiblingKey]),
          remoteId: c.paymentId,
          state: "unknown",
          createdAt: at,
          updatedAt: at,
        });
      }
      return res;
    },
  } as unknown as PaymentGatewayPort);
  const lateSiblingReject = await f.requestRecon(f.shopA.orgId, `/${c.orderCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Confirm while late sibling dispatch appeared" }),
  });
  f.registerGatewayOverride(f.btRoute.merchantAccountId, null);
  assert.equal(lateSiblingReject.status, 409, lateSiblingReject.text);
  assert.match(lateSiblingReject.text, /sibling operation appeared/i);
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, c.orderCapOp.operationKey)))[0].state, "unknown");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, c.order.id)))[0].financialStatus, "authorized");

  // Retire the conflicting sibling attempt, then retry -> succeeds (200) and settles order!
  await f.adminDb.update(providerOperations)
    .set({ state: "refused", lastErrorCode: "reconciled_failed" })
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, lateSiblingKey)));
  const cleanConfirm = await f.requestRecon(f.shopA.orgId, `/${c.orderCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Retry manual capture confirm with stable fences" }),
  });
  assert.equal(cleanConfirm.status, 200, cleanConfirm.text);
  assert.equal(cleanConfirm.json?.resolved, true);
  assert.equal(cleanConfirm.json?.operation, "order_capture");
  assert.equal(cleanConfirm.json?.state, "confirmed");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, c.order.id)))[0].financialStatus, "paid");
});

test("PG18: P1-12 PayPal manual bind_candidate rejects prior failed attempt refund IDs and historical attempt custom_id tags while accepting current attempt tag", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_p12_paypal_attempt_bind");
  const ppOrder = await f.placePayPalOrder(10_000n);
  const opKey = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: opKey,
    orderId: ppOrder.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrder.paymentId,
    status: "pending",
    amountMinor: 2500n,
    createdAt: new Date(f.now()),
  });

  // Attempt 1 fails at PayPal -> records RF-ATTEMPT-1 with attempt-1 custom_id and refused state.
  f.fakePayPal.nextRefundStatus = "FAILED";
  const attempt1 = await f.makePayPalGateway().refund({
    key: opKey,
    paymentId: ppOrder.captureId,
    amount: { currency: "CAD", minor: 2500n },
  }, call);
  assert.ok(attempt1.ok && attempt1.value.status === "failed");
  const attempt1RefundId = attempt1.value.id;
  const [opAfter1] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operationKey, opKey),
  ));
  assert.equal(opAfter1.state, "refused");
  assert.equal(opAfter1.lastErrorCode, PAYPAL_REFUND_FAILED_ERROR);
  assert.equal(opAfter1.remoteId, attempt1RefundId);

  // Attempt 2 times out after creating a PayPal refund carrying attempt-2 custom_id -> op is unknown with remoteId=null.
  f.fakePayPal.fault("timeout", /\/refund$/);
  const attempt2 = await f.makePayPalGateway().refund({
    key: opKey,
    paymentId: ppOrder.captureId,
    amount: { currency: "CAD", minor: 2500n },
  }, call);
  assert.equal(attempt2.ok, false);
  const [opAfter2] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operationKey, opKey),
  ));
  assert.equal(opAfter2.state, "unknown");
  assert.equal(opAfter2.remoteId, null);

  const attempt2CustomId = paypalRefundAttemptCustomId(opKey, 2);
  const attempt2Refund = [...f.fakePayPal.refunds.values()].find((r) => r.custom_id === attempt2CustomId);
  assert.ok(attempt2Refund, "attempt 2 refund carrying attempt-2 custom_id must exist in FakePayPal");

  // Even if attempt 1's refund later appears COMPLETED, bind_candidate MUST reject RF-ATTEMPT-1 with 409!
  f.fakePayPal.setRefundStatus(attempt1RefundId, "COMPLETED");
  const opId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: opKey,
  });
  const rejectAttempt1Res = await f.requestRecon(f.shopA.orgId, `/${opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: attempt1RefundId,
      reason: "Attempt to bind failed attempt-1 refund to uncertain attempt 2",
    }),
  });
  assert.equal(rejectAttempt1Res.status, 409, rejectAttempt1Res.text);
  const [opStillUncertain] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operationKey, opKey),
  ));
  assert.equal(opStillUncertain.state, "unknown");
  assert.equal(opStillUncertain.remoteId, null);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, ppOrder.orderId)))[0].refundedMinor, 0n);

  // A different refund carrying attempt-1's custom_id (even if not in priorFailedRefundIds) MUST ALSO be rejected with 409!
  const tokRes = await f.fakePayPal.fetch("https://api-m.sandbox.paypal.com/v1/oauth2/token", {
    method: "POST",
    headers: { authorization: "Basic " + Buffer.from("platform:test-only").toString("base64"), "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials",
  });
  const ppToken = (await tokRes.json() as { access_token: string }).access_token;
  const ppAssertion = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") + "."
    + Buffer.from(JSON.stringify({ iss: "platform", payer_id: "PP_RECON_SELLER" })).toString("base64url") + ".";
  const staleTagRes = await f.fakePayPal.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${ppOrder.captureId}/refund`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ppToken}`,
      "paypal-auth-assertion": ppAssertion,
      "paypal-request-id": "pp-p12-stale-a1-" + randomUUID(),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      amount: { currency_code: "CAD", value: "25.00" },
      custom_id: paypalRefundAttemptCustomId(opKey, 1),
    }),
  });
  assert.equal(staleTagRes.status, 201);
  const staleTagRefund = await staleTagRes.json() as { id: string };

  const rejectStaleTagRes = await f.requestRecon(f.shopA.orgId, `/${opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: staleTagRefund.id,
      reason: "Attempt to bind refund carrying historical attempt-1 custom_id",
    }),
  });
  assert.equal(rejectStaleTagRes.status, 409, rejectStaleTagRes.text);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, ppOrder.orderId)))[0].refundedMinor, 0n);

  // Binding attempt 2's own refund (matching current attempt-2 custom_id) succeeds and settles attempt 2!
  const acceptAttempt2Res = await f.requestRecon(f.shopA.orgId, `/${opId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: attempt2Refund.id,
      reason: "Bind verified current attempt-2 refund",
    }),
  });
  assert.equal(acceptAttempt2Res.status, 200, acceptAttempt2Res.text);
  assert.equal(acceptAttempt2Res.json?.resolved, true);
  assert.equal(acceptAttempt2Res.json?.operation, "refund");
  assert.equal(acceptAttempt2Res.json?.providerReferenceId, attempt2Refund.id);
  const [opSettled] = await f.adminDb.select().from(providerOperations).where(and(
    eq(providerOperations.orgId, f.shopA.orgId),
    eq(providerOperations.operationKey, opKey),
  ));
  assert.equal(opSettled.state, "confirmed");
  assert.equal(opSettled.remoteId, attempt2Refund.id);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, ppOrder.orderId)))[0].refundedMinor, 2500n);
});

test("PG18: O-Fix1 #1 PayPal capture and void confirm with remoteId=null rejects active lease without mutating op and settles cleanly after lease expiry", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_ofix1_pp_manual_lease");

  async function seedAuthorizedPayPalOrder(email: string) {
    const ppGw = f.makePayPalGateway();
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], email);
    const checkoutId = randomUUID();
    const createdAt = new Date(f.now());
    const [variantRow] = await f.adminDb.select({ productId: variants.productId }).from(variants)
      .where(and(eq(variants.orgId, f.shopA.orgId), eq(variants.id, f.shopA.B.id)));
    const [curLevel] = await f.adminDb.select().from(inventoryLevels).where(and(
      eq(inventoryLevels.orgId, f.shopA.orgId),
      eq(inventoryLevels.variantId, f.shopA.B.id),
      eq(inventoryLevels.locationId, f.shopA.locationId),
    ));
    await f.adminDb.update(carts).set({ status: "checking_out", version: 2 }).where(eq(carts.id, cart.id));
    await f.adminDb.insert(checkouts).values({
      orgId: f.shopA.orgId,
      id: checkoutId,
      cartId: cart.id,
      cartVersion: 1,
      status: "open",
      captureMethod: "manual",
      currency: "CAD",
      subtotalMinor: 2500n,
      totalMinor: 2500n,
      lines: [{
        lineId: randomUUID(),
        variantId: f.shopA.B.id,
        productId: variantRow.productId,
        productTitle: "Tee",
        variantTitle: "Large",
        sku: null,
        quantity: 1,
        unitMinor: "2500",
        discountMinor: "0",
        requiresShipping: false,
        attributes: [],
        allocations: [],
      }],
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      expiresAt: new Date(f.now() + 3600_000),
      createdAt,
    });
    await f.adminDb.insert(inventoryReservations).values({
      orgId: f.shopA.orgId,
      id: randomUUID(),
      checkoutId,
      variantId: f.shopA.B.id,
      locationId: f.shopA.locationId,
      quantity: 1,
      status: "active",
      expiresAt: new Date(f.now() + 3600_000),
      createdAt,
    });
    await f.adminDb.update(inventoryLevels).set({ reserved: curLevel.reserved + 1 }).where(and(
      eq(inventoryLevels.orgId, f.shopA.orgId),
      eq(inventoryLevels.variantId, f.shopA.B.id),
      eq(inventoryLevels.locationId, f.shopA.locationId),
    ));
    const sess = await ppGw.createSession({
      key: `pp-ofix1-sess-${checkoutId}`,
      checkoutId,
      snapshotId: checkoutId,
      method: "paypal",
      capture: "manual",
      amount: { currency: "CAD", minor: 2500n },
      returnUrl: "https://shop.example/return",
      shippingRequired: false,
    }, call);
    assert.ok(sess.ok);
    await f.adminDb.update(checkouts).set({ providerSessionId: sess.value.id }).where(eq(checkouts.id, checkoutId));
    f.fakePayPal.approve(sess.value.id);
    const auth = await ppGw.confirm({ key: `paypal_confirm_${checkoutId}`, sessionId: sess.value.id, token: sess.value.id }, call);
    assert.ok(auth.ok && auth.value.paymentId && auth.value.state === "authorized");
    await f.adminDb.transaction((tx) => applyGatewayCheckout(tx, f.ppRoute, auth.value, createdAt, { shippingVerified: true }));
    const [order] = await f.adminDb.select().from(orders).where(eq(orders.checkoutId, checkoutId));
    assert.ok(order && order.financialStatus === "authorized");
    return { order, authId: auth.value.paymentId, sessionId: sess.value.id };
  }

  // (1) PayPal capture op with remoteId === null: active lease -> 409 (op untouched); expired lease -> 200 and settles order!
  const capOrder = await seedAuthorizedPayPalOrder("ofix1-pp-cap@example.org");
  const capKey = `pp-ofix1-cap-${randomUUID()}`;
  f.fakePayPal.fault("timeout", /\/capture$/);
  const capAttempt = await f.makePayPalGateway().capture({
    key: capKey,
    paymentId: capOrder.authId,
    amount: { currency: "CAD", minor: 2500n },
  }, call);
  assert.equal(capAttempt.ok, false);
  const activeCapLease = new Date(Date.now() + 300_000);
  await f.adminDb.update(providerOperations)
    .set({ state: "sent", remoteId: null, leaseUntil: activeCapLease })
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, capKey)));
  const capOpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: capKey,
  });

  const capActiveLeaseRes = await f.requestRecon(f.shopA.orgId, `/${capOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Try confirming PayPal capture while lease is active" }),
  });
  assert.equal(capActiveLeaseRes.status, 409, capActiveLeaseRes.text);
  assert.match(capActiveLeaseRes.text, /active lease/i);
  const [capOpStillLeased] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, capKey)));
  assert.equal(capOpStillLeased.state, "sent");
  assert.equal(capOpStillLeased.remoteId, null);
  assert.equal(capOpStillLeased.leaseUntil?.getTime(), activeCapLease.getTime());
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, capOrder.order.id)))[0].financialStatus, "authorized");

  await f.adminDb.update(providerOperations)
    .set({ leaseUntil: new Date(Date.now() - 60_000) })
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, capKey)));
  const capExpiredLeaseRes = await f.requestRecon(f.shopA.orgId, `/${capOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Confirm PayPal capture after lease expiry" }),
  });
  assert.equal(capExpiredLeaseRes.status, 200, capExpiredLeaseRes.text);
  assert.equal(capExpiredLeaseRes.json?.resolved, true);
  assert.equal(capExpiredLeaseRes.json?.state, "confirmed");
  assert.equal(capExpiredLeaseRes.json?.providerStatus, "paid");
  const expectedCaptureId = capExpiredLeaseRes.json?.providerReferenceId as string;
  assert.ok(expectedCaptureId && expectedCaptureId.startsWith("C"));
  const [capOrderAfter] = await f.adminDb.select().from(orders).where(eq(orders.id, capOrder.order.id));
  assert.equal(capOrderAfter.financialStatus, "paid");
  assert.equal(capOrderAfter.capturedMinor, 2500n);
  assert.equal(capOrderAfter.providerChargeId, expectedCaptureId);
  const [capOpDone] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, capKey)));
  assert.equal(capOpDone.state, "confirmed");
  assert.equal(capOpDone.remoteId, expectedCaptureId);
  assert.equal(capOpDone.leaseUntil, null);

  // (2) PayPal void op with remoteId === null: active lease -> 409 (op untouched); expired lease -> 200 and settles void!
  const voidOrder = await seedAuthorizedPayPalOrder("ofix1-pp-void@example.org");
  const voidKey = `pp-ofix1-void-${randomUUID()}`;
  f.fakePayPal.fault("timeout", /\/void$/);
  const voidAttempt = await f.makePayPalGateway().void({
    key: voidKey,
    paymentId: voidOrder.authId,
  }, call);
  assert.equal(voidAttempt.ok, false);
  const activeVoidLease = new Date(Date.now() + 300_000);
  await f.adminDb.update(providerOperations)
    .set({ state: "sent", remoteId: null, leaseUntil: activeVoidLease })
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, voidKey)));
  const voidOpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: voidKey,
  });

  const voidActiveLeaseRes = await f.requestRecon(f.shopA.orgId, `/${voidOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Try confirming PayPal void while lease is active" }),
  });
  assert.equal(voidActiveLeaseRes.status, 409, voidActiveLeaseRes.text);
  assert.match(voidActiveLeaseRes.text, /active lease/i);
  const [voidOpStillLeased] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, voidKey)));
  assert.equal(voidOpStillLeased.state, "sent");
  assert.equal(voidOpStillLeased.remoteId, null);
  assert.equal(voidOpStillLeased.leaseUntil?.getTime(), activeVoidLease.getTime());
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, voidOrder.order.id)))[0].financialStatus, "authorized");

  await f.adminDb.update(providerOperations)
    .set({ leaseUntil: new Date(Date.now() - 60_000) })
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, voidKey)));
  const voidExpiredLeaseRes = await f.requestRecon(f.shopA.orgId, `/${voidOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Confirm PayPal void after lease expiry" }),
  });
  assert.equal(voidExpiredLeaseRes.status, 200, voidExpiredLeaseRes.text);
  assert.equal(voidExpiredLeaseRes.json?.resolved, true);
  assert.equal(voidExpiredLeaseRes.json?.state, "confirmed");
  assert.equal(voidExpiredLeaseRes.json?.providerStatus, "voided");
  assert.equal(voidExpiredLeaseRes.json?.providerReferenceId, voidOrder.authId);
  const [voidOrderAfter] = await f.adminDb.select().from(orders).where(eq(orders.id, voidOrder.order.id));
  assert.equal(voidOrderAfter.financialStatus, "voided");
  const [voidOpDone] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, voidKey)));
  assert.equal(voidOpDone.state, "confirmed");
  assert.equal(voidOpDone.remoteId, voidOrder.authId);
  assert.equal(voidOpDone.leaseUntil, null);
});

test("PG18: O-Fix1 #2 revalidateLockedManualAuthorizationOps blocks confirm on late refused paired dispatch and on already-confirmed competing sibling", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_ofix1_manual_conflicts");

  async function seedAuthorizedBraintreeOrder(email: string) {
    const cart = await newCart(f.shopA, [{ variant: f.shopA.B, quantity: 1 }], [], email);
    const checkoutId = randomUUID();
    const createdAt = new Date(f.now());
    const [variantRow] = await f.adminDb.select({ productId: variants.productId }).from(variants)
      .where(and(eq(variants.orgId, f.shopA.orgId), eq(variants.id, f.shopA.B.id)));
    const [curLevel] = await f.adminDb.select().from(inventoryLevels).where(and(
      eq(inventoryLevels.orgId, f.shopA.orgId),
      eq(inventoryLevels.variantId, f.shopA.B.id),
      eq(inventoryLevels.locationId, f.shopA.locationId),
    ));
    await f.adminDb.update(carts).set({ status: "checking_out", version: 2 }).where(eq(carts.id, cart.id));
    await f.adminDb.insert(checkouts).values({
      orgId: f.shopA.orgId,
      id: checkoutId,
      cartId: cart.id,
      cartVersion: 1,
      status: "open",
      captureMethod: "manual",
      currency: "CAD",
      subtotalMinor: 2500n,
      totalMinor: 2500n,
      lines: [{
        lineId: randomUUID(),
        variantId: f.shopA.B.id,
        productId: variantRow.productId,
        productTitle: "Tee",
        variantTitle: "Large",
        sku: null,
        quantity: 1,
        unitMinor: "2500",
        discountMinor: "0",
        requiresShipping: true,
        attributes: [],
        allocations: [],
      }],
      paymentProvider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      expiresAt: new Date(f.now() + 3600_000),
      createdAt,
    });
    await f.adminDb.insert(inventoryReservations).values({
      orgId: f.shopA.orgId,
      id: randomUUID(),
      checkoutId,
      variantId: f.shopA.B.id,
      locationId: f.shopA.locationId,
      quantity: 1,
      status: "active",
      expiresAt: new Date(f.now() + 3600_000),
      createdAt,
    });
    await f.adminDb.update(inventoryLevels).set({ reserved: curLevel.reserved + 1 }).where(and(
      eq(inventoryLevels.orgId, f.shopA.orgId),
      eq(inventoryLevels.variantId, f.shopA.B.id),
      eq(inventoryLevels.locationId, f.shopA.locationId),
    ));
    const sess = await f.btGateway.createSession({
      key: `bt-ofix1-m2-sess-${checkoutId}`,
      checkoutId,
      snapshotId: checkoutId,
      method: "embedded",
      capture: "manual",
      amount: { currency: "CAD", minor: 2500n },
      returnUrl: "https://shop.example/return",
    }, call);
    assert.ok(sess.ok);
    const auth = await f.btGateway.confirm({
      key: `bt-ofix1-m2-conf-${checkoutId}`,
      sessionId: sess.value.id,
      token: f.fakeBraintree.nonce("card"),
    }, call);
    assert.ok(auth.ok && auth.value.paymentId && auth.value.state === "authorized");
    await settleBraintreeCheckout(f.adminDb, f.btRoute, auth.value, createdAt);
    const [order] = await f.adminDb.select().from(orders).where(eq(orders.checkoutId, checkoutId));
    assert.ok(order);
    const submitted = await f.fakeBraintree.transaction.submitForSettlement(auth.value.paymentId, "25.00");
    assert.equal(submitted.success, true);
    return { order, paymentId: auth.value.paymentId, createdAt };
  }

  // (a) Late refused paired dispatch appears between pre-tx read and locked confirm -> MUST reject 409!
  const c1 = await seedAuthorizedBraintreeOrder("ofix1-m2-late-refused@example.org");
  const lateDispatchKey = digest(["bt-ofix1-late-dispatch", c1.order.id]);
  const orderCap1Key = `order:${c1.order.id}:${randomUUID()}:2500`;
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: orderCap1Key,
    operation: "order_capture",
    requestDigest: lateDispatchKey,
    remoteId: c1.paymentId,
    state: "unknown",
    createdAt: c1.createdAt,
    updatedAt: c1.createdAt,
  });
  const orderCap1OpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: orderCap1Key,
  });
  const origRetrieve = f.btGateway.retrievePayment.bind(f.btGateway);
  let injectedRefusedDispatch = false;
  f.registerGatewayOverride(f.btRoute.merchantAccountId, {
    ...f.btGateway,
    retrievePayment: async (id: string, opts: Parameters<PaymentGatewayPort["retrievePayment"]>[1]) => {
      const res = await origRetrieve(id, opts);
      if (!injectedRefusedDispatch) {
        injectedRefusedDispatch = true;
        await f.adminDb.insert(providerOperations).values({
          orgId: f.shopA.orgId,
          paymentProvider: "braintree",
          providerAccountId: f.btRoute.accountId,
          merchantAccountId: f.btRoute.merchantAccountId,
          operationKey: lateDispatchKey,
          operation: "capture",
          requestDigest: digest(["late-dispatch-body", lateDispatchKey]),
          remoteId: c1.paymentId,
          state: "refused",
          lastErrorCode: "reconciled_failed",
          createdAt: c1.createdAt,
          updatedAt: c1.createdAt,
        });
      }
      return res;
    },
  } as unknown as PaymentGatewayPort);
  const lateRefusedRes = await f.requestRecon(f.shopA.orgId, `/${orderCap1OpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Confirm while late paired dispatch became refused" }),
  });
  f.registerGatewayOverride(f.btRoute.merchantAccountId, null);
  assert.equal(lateRefusedRes.status, 409, lateRefusedRes.text);
  assert.match(lateRefusedRes.text, /already refused/i);
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, orderCap1Key)))[0].state, "unknown");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, c1.order.id)))[0].financialStatus, "authorized");

  // (b) Already-confirmed non-paired sibling order_capture blocks confirming a competing sibling order_capture or unpaired capture on the same order!
  const c2 = await seedAuthorizedBraintreeOrder("ofix1-m2-confirmed-sibling@example.org");
  const sibAKey = `order:${c2.order.id}:${randomUUID()}:2500`;
  const sibBKey = `order:${c2.order.id}:${randomUUID()}:2500`;
  const unpairedCapKey = `bt-ofix1-unpaired-cap-${randomUUID()}`;
  const unpairedCapDigest = digest(["bt-ofix1-unpaired", unpairedCapKey]);
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: sibAKey,
    operation: "order_capture",
    requestDigest: digest(["sib-a", sibAKey]),
    remoteId: c2.paymentId,
    state: "unknown",
    createdAt: c2.createdAt,
    updatedAt: c2.createdAt,
  });
  const sibAOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: sibAKey,
  });

  // First confirm Sibling A -> succeeds (200) and settles order to paid!
  const confirmSibA = await f.requestRecon(f.shopA.orgId, `/${sibAOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Confirm winning capture sibling A" }),
  });
  assert.equal(confirmSibA.status, 200, confirmSibA.text);
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, sibAKey)))[0].state, "confirmed");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, c2.order.id)))[0].financialStatus, "paid");

  // Seed competing sibling order_capture (remoteId: null) and unpaired capture op while Sibling A is ALREADY confirmed.
  await f.adminDb.insert(paymentSnapshots).values({
    orgId: f.shopA.orgId,
    id: unpairedCapDigest.slice(0, 32),
    money: { orderId: c2.order.id, minor: "2500", currency: "CAD", scope: `payment:${c2.paymentId}` },
    currency: "CAD",
    lines: [],
    tax: {},
    createdAt: c2.createdAt,
  });
  await f.adminDb.insert(providerOperations).values([
    {
      orgId: f.shopA.orgId,
      paymentProvider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      operationKey: sibBKey,
      operation: "order_capture",
      requestDigest: digest(["sib-b", sibBKey]),
      remoteId: null,
      state: "unknown",
      createdAt: c2.createdAt,
      updatedAt: c2.createdAt,
    },
    {
      orgId: f.shopA.orgId,
      paymentProvider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      operationKey: unpairedCapKey,
      operation: "capture",
      requestDigest: unpairedCapDigest,
      remoteId: null,
      state: "unknown",
      createdAt: c2.createdAt,
      updatedAt: c2.createdAt,
    },
  ]);
  const sibBOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: sibBKey,
  });
  const unpairedCapOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: unpairedCapKey,
  });

  // Confirming competing Sibling B or unpaired capture while Sibling A is ALREADY confirmed MUST be rejected with 409!
  const confirmSibB = await f.requestRecon(f.shopA.orgId, `/${sibBOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Attempt confirming competing capture sibling B" }),
  });
  assert.equal(confirmSibB.status, 409, confirmSibB.text);
  assert.match(confirmSibB.text, /already confirmed/i);
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, sibBKey)))[0].state, "unknown");

  const confirmUnpairedCap = await f.requestRecon(f.shopA.orgId, `/${unpairedCapOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Attempt confirming unpaired capture when sibling order_capture is already confirmed" }),
  });
  assert.equal(confirmUnpairedCap.status, 409, confirmUnpairedCap.text);
  assert.match(confirmUnpairedCap.text, /already confirmed/i);
  assert.equal((await f.adminDb.select().from(providerOperations).where(eq(providerOperations.operationKey, unpairedCapKey)))[0].state, "unknown");
});

test("PG18: O-Fix1 #3 unbound PayPal refund confirm/mark_failed reject attempt-advancement TOCTOU and persist attempt-2 ambiguous candidates cleanly", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_ofix1_pp_refund_toctou");

  async function createUntaggedPayPalRefund(captureId: string, value: string, status: "COMPLETED" | "FAILED") {
    const tokRes = await f.fakePayPal.fetch("https://api-m.sandbox.paypal.com/v1/oauth2/token", {
      method: "POST",
      headers: {
        authorization: "Basic " + Buffer.from("platform:test-only").toString("base64"),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    });
    const ppToken = (await tokRes.json() as { access_token: string }).access_token;
    const ppAssertion = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") + "."
      + Buffer.from(JSON.stringify({ iss: "platform", payer_id: "PP_RECON_SELLER" })).toString("base64url") + ".";
    f.fakePayPal.nextRefundStatus = status;
    const res = await f.fakePayPal.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${captureId}/refund`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ppToken}`,
        "paypal-auth-assertion": ppAssertion,
        "paypal-request-id": "pp-ofix1-ext-" + randomUUID(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ amount: { currency_code: "CAD", value } }),
    });
    assert.equal(res.status, 201);
    return (await res.json() as { id: string }).id;
  }

  // (a1) Unbound PayPal refund confirm: attempt advances 1 -> 2 between pre-tx verification and withTx lock -> 409!
  const ppOrderA = await f.placePayPalOrder(10_000n);
  const confirmKey = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: confirmKey,
    orderId: ppOrderA.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrderA.paymentId,
    status: "pending",
    amountMinor: 2000n,
    createdAt: new Date(f.now()),
  });
  f.fakePayPal.fault("503", /\/refund$/);
  assert.equal((await f.makePayPalGateway().refund({
    key: confirmKey,
    paymentId: ppOrderA.captureId,
    amount: { currency: "CAD", minor: 2000n },
  }, call)).ok, false);
  const [confirmOpInitial] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, confirmKey)));
  const extA1Ok = await createUntaggedPayPalRefund(ppOrderA.captureId, "20.00", "COMPLETED");

  const confirmOpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: confirmKey,
  });
  const realPpA = f.makePayPalGateway();
  let injectedAdvanceConfirm = false;
  f.registerGatewayOverride(f.ppMerchant.id, {
    ...realPpA,
    retrieveRefund: async (refundId: string, captureId: string, expectedAmount: { currency: string; minor: bigint }, opts: Parameters<PaymentGatewayPort["retrievePayment"]>[1]) => {
      const res = await realPpA.retrieveRefund(refundId, captureId, expectedAmount, opts);
      if (!injectedAdvanceConfirm) {
        injectedAdvanceConfirm = true;
        // Advance attempt 1 -> 2 (snapshot + attemptFence) between pre-tx lookup and withTx lock!
        const at = new Date(f.now());
        await f.adminDb.insert(paymentSnapshots).values({
          orgId: f.shopA.orgId,
          id: digest(["paypal:refund:attempt_start", confirmOpInitial.requestDigest, 2]).slice(0, 32),
          money: { kind: "paypal_refund_attempt", operationKey: confirmKey, attempt: 2, priorFailedRefundId: null, startedAt: at.toISOString() },
          currency: "CAD",
          lines: [],
          tax: {},
          createdAt: at,
        });
        await f.adminDb.update(providerOperations)
          .set({ attemptFence: confirmOpInitial.attemptFence + 1 })
          .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, confirmKey)));
      }
      return res;
    },
  } as unknown as PaymentGatewayPort);
  const toctouConfirmRes = await f.requestRecon(f.shopA.orgId, `/${confirmOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "confirm",
      providerReferenceId: extA1Ok,
      reason: "Attempt unbound confirm while attempt advances 1 -> 2",
    }),
  });
  f.registerGatewayOverride(f.ppMerchant.id, null);
  assert.equal(toctouConfirmRes.status, 409, toctouConfirmRes.text);
  const [confirmOpAfter] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, confirmKey)));
  assert.equal(confirmOpAfter.remoteId, null, "TOCTOU confirm must never bind attempt-1 refund onto attempt 2");
  assert.equal(confirmOpAfter.state, "unknown");
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, confirmKey)))[0].status, "pending");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, ppOrderA.orderId)))[0].refundedMinor, 0n);

  // (a2) Unbound PayPal refund mark_failed: attempt advances 1 -> 2 between pre-tx verification and withTx lock -> 409!
  const ppOrderB = await f.placePayPalOrder(10_000n);
  const failKey = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: failKey,
    orderId: ppOrderB.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrderB.paymentId,
    status: "pending",
    amountMinor: 2000n,
    createdAt: new Date(f.now()),
  });
  f.fakePayPal.fault("503", /\/refund$/);
  assert.equal((await f.makePayPalGateway().refund({
    key: failKey,
    paymentId: ppOrderB.captureId,
    amount: { currency: "CAD", minor: 2000n },
  }, call)).ok, false);
  const [failOpInitial] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, failKey)));
  const extA1Fail = await createUntaggedPayPalRefund(ppOrderB.captureId, "20.00", "FAILED");

  const failOpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: failKey,
  });
  const realPpB = f.makePayPalGateway();
  let injectedAdvanceFail = false;
  f.registerGatewayOverride(f.ppMerchant.id, {
    ...realPpB,
    retrieveRefund: async (refundId: string, captureId: string, expectedAmount: { currency: string; minor: bigint }, opts: Parameters<PaymentGatewayPort["retrievePayment"]>[1]) => {
      const res = await realPpB.retrieveRefund(refundId, captureId, expectedAmount, opts);
      if (!injectedAdvanceFail) {
        injectedAdvanceFail = true;
        // Advance attempt 1 -> 2 (snapshot only, proving in-tx verifyPayPalRefundCandidateForCurrentAttempt catches attempt drift too!)
        const at = new Date(f.now());
        await f.adminDb.insert(paymentSnapshots).values({
          orgId: f.shopA.orgId,
          id: digest(["paypal:refund:attempt_start", failOpInitial.requestDigest, 2]).slice(0, 32),
          money: { kind: "paypal_refund_attempt", operationKey: failKey, attempt: 2, priorFailedRefundId: null, startedAt: at.toISOString() },
          currency: "CAD",
          lines: [],
          tax: {},
          createdAt: at,
        });
      }
      return res;
    },
  } as unknown as PaymentGatewayPort);
  const toctouFailRes = await f.requestRecon(f.shopA.orgId, `/${failOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "mark_failed",
      providerReferenceId: extA1Fail,
      reason: "Attempt unbound mark_failed while attempt advances 1 -> 2",
    }),
  });
  f.registerGatewayOverride(f.ppMerchant.id, null);
  assert.equal(toctouFailRes.status, 409, toctouFailRes.text);
  const [failOpAfter] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, failKey)));
  assert.equal(failOpAfter.remoteId, null, "TOCTOU mark_failed must never bind attempt-1 refund onto attempt 2");
  assert.equal(failOpAfter.state, "unknown");
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, failKey)))[0].status, "pending");

  // (b) Attempt-2 ambiguous candidates persist and resolve cleanly even after attempt 1 was parked ambiguous!
  const ppOrderC = await f.placePayPalOrder(10_000n);
  const ambKey = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: ambKey,
    orderId: ppOrderC.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrderC.paymentId,
    status: "pending",
    amountMinor: 2000n,
    createdAt: new Date(f.now()),
  });

  // Attempt 1 fails with 503 and parks ambiguous with untagged FAILED refund R_A1_EXT_FAIL.
  f.fakePayPal.fault("503", /\/refund$/);
  assert.equal((await f.makePayPalGateway().refund({
    key: ambKey,
    paymentId: ppOrderC.captureId,
    amount: { currency: "CAD", minor: 2000n },
  }, call)).ok, false);
  const rA1ExtFail = await createUntaggedPayPalRefund(ppOrderC.captureId, "20.00", "FAILED");
  const park1 = await f.makePayPalGateway().findOperation(ambKey, call);
  assert.deepEqual(park1, {
    ok: false,
    error: { kind: "provider", code: "conflict", unknown: true, reason: "ambiguous_refund" },
  });
  const [ambOpAfter1] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, ambKey)));
  assert.equal(ambOpAfter1.lastErrorCode, PAYPAL_AMBIGUOUS_REFUND_ERROR);
  const [snapA1] = await f.adminDb.select().from(paymentSnapshots).where(and(
    eq(paymentSnapshots.orgId, f.shopA.orgId),
    eq(paymentSnapshots.id, paypalAmbiguousCandidatesSnapshotId(ambOpAfter1.requestDigest, 1)),
  ));
  assert.ok(snapA1, "attempt-1 ambiguous candidates snapshot must be persisted");

  // Bind attempt 1's failed candidate -> transitions op to refused/PAYPAL_REFUND_FAILED_ERROR so attempt 2 can start.
  const ambOpId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ambKey,
  });
  const bindA1 = await f.requestRecon(f.shopA.orgId, `/${ambOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "bind_candidate",
      providerReferenceId: rA1ExtFail,
      reason: "Bind attempt-1 failed ambiguous refund",
    }),
  });
  assert.equal(bindA1.status, 200, bindA1.text);
  assert.equal(bindA1.json?.resolutionStatus, "provider_failed");

  // Reset local refund row back to pending for retry, then start Attempt 2 with 503 and a new untagged COMPLETED refund R_A2_EXT_OK!
  await f.adminDb.update(refunds).set({ status: "pending", providerRefundId: null })
    .where(and(eq(refunds.orgId, f.shopA.orgId), eq(refunds.id, ambKey)));
  f.fakePayPal.fault("503", /\/refund$/);
  assert.equal((await f.makePayPalGateway().refund({
    key: ambKey,
    paymentId: ppOrderC.captureId,
    amount: { currency: "CAD", minor: 2000n },
  }, call)).ok, false);
  const rA2ExtOk = await createUntaggedPayPalRefund(ppOrderC.captureId, "20.00", "COMPLETED");
  const park2 = await f.makePayPalGateway().findOperation(ambKey, call);
  assert.deepEqual(park2, {
    ok: false,
    error: { kind: "provider", code: "conflict", unknown: true, reason: "ambiguous_refund" },
  });

  // Attempt-2 ambiguous candidates snapshot must exist under attempt 2's distinct snapshot ID (not dropped by attempt-1 conflict!).
  const [snapA2] = await f.adminDb.select().from(paymentSnapshots).where(and(
    eq(paymentSnapshots.orgId, f.shopA.orgId),
    eq(paymentSnapshots.id, paypalAmbiguousCandidatesSnapshotId(ambOpAfter1.requestDigest, 2)),
  ));
  assert.ok(snapA2, "attempt-2 ambiguous candidates snapshot must be persisted under attempt-2 ID");
  assert.deepEqual(
    ((snapA2.money as { candidates: { id: string }[] }).candidates).map((c) => c.id),
    [rA2ExtOk],
  );

  // Reconciliation list endpoint must surface attempt 2's candidate (NOT attempt 1's stale candidate)!
  const listRes = await withOrg(f.shopA.orgId, () => listPaymentReconciliationItems(f.appDb, f.shopA.orgId, { provider: "paypal" }));
  const listedAmb = listRes.items.find((it) => it.operationId === ambOpId);
  assert.ok(listedAmb, "attempt-2 ambiguous refund must appear in reconciliation list");
  assert.deepEqual(listedAmb.candidates.map((c) => c.id), [rA2ExtOk]);

  // Confirming attempt 2's candidate via unbound confirm resolves and settles attempt 2 cleanly!
  const confirmA2 = await f.requestRecon(f.shopA.orgId, `/${ambOpId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "confirm",
      providerReferenceId: rA2ExtOk,
      reason: "Confirm verified attempt-2 ambiguous candidate",
    }),
  });
  assert.equal(confirmA2.status, 200, confirmA2.text);
  assert.equal(confirmA2.json?.resolved, true);
  assert.equal(confirmA2.json?.state, "confirmed");
  assert.equal(confirmA2.json?.providerReferenceId, rA2ExtOk);
  const [ambOpFinal] = await f.adminDb.select().from(providerOperations)
    .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, ambKey)));
  assert.equal(ambOpFinal.state, "confirmed");
  assert.equal(ambOpFinal.remoteId, rA2ExtOk);
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, ambKey)))[0].status, "succeeded");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, ppOrderC.orderId)))[0].refundedMinor, 2000n);
});

test("PG18: P1-14 PayPal direct pending-refund resolution enforces owning-operation fences and current-attempt attribution under PG18 locks", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_p14_pp_direct_ownership");

  const tokRes = await f.fakePayPal.fetch("https://api-m.sandbox.paypal.com/v1/oauth2/token", {
    method: "POST",
    headers: {
      authorization: "Basic " + Buffer.from("platform:test-only").toString("base64"),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  const ppToken = (await tokRes.json() as { access_token: string }).access_token;
  const ppAssertion = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url") + "."
    + Buffer.from(JSON.stringify({ iss: "platform", payer_id: "PP_RECON_SELLER" })).toString("base64url") + ".";

  async function createTaggedPayPalRefund(captureId: string, value: string, status: "COMPLETED" | "FAILED", customId?: string) {
    f.fakePayPal.nextRefundStatus = status;
    const res = await f.fakePayPal.fetch(`https://api-m.sandbox.paypal.com/v2/payments/captures/${captureId}/refund`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ppToken}`,
        "paypal-auth-assertion": ppAssertion,
        "paypal-request-id": "pp-p14-" + randomUUID(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        amount: { currency_code: "CAD", value },
        ...(customId !== undefined ? { custom_id: customId } : {}),
      }),
    });
    assert.equal(res.status, 201);
    return (await res.json() as { id: string }).id;
  }

  // (A) Failed PayPal attempt 1 + uncertain attempt 2 -> direct rf:<refundId> resolution (confirm & mark_failed)
  //     with attempt 1's ID, attempt 1's tag, or attempt 2's ID MUST be rejected with 409 before provider calls!
  const ppOrderA = await f.placePayPalOrder(10_000n);
  const refundAId = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: refundAId,
    orderId: ppOrderA.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrderA.paymentId,
    providerRefundId: null,
    status: "pending",
    amountMinor: 2500n,
    createdAt: new Date(f.now()),
  });

  f.fakePayPal.nextRefundStatus = "FAILED";
  const a1Res = await f.makePayPalGateway().refund({
    key: refundAId,
    paymentId: ppOrderA.captureId,
    amount: { currency: "CAD", minor: 2500n },
  }, call);
  assert.ok(a1Res.ok && a1Res.value.status === "failed");
  const attempt1RefundId = a1Res.value.id;

  // Attempt 2 times out after creating an attempt-2 refund -> owning op is state='unknown', remoteId=null.
  f.fakePayPal.fault("timeout", /\/refund$/);
  const a2Res = await f.makePayPalGateway().refund({
    key: refundAId,
    paymentId: ppOrderA.captureId,
    amount: { currency: "CAD", minor: 2500n },
  }, call);
  assert.equal(a2Res.ok, false);
  const attempt2Refund = [...f.fakePayPal.refunds.values()].find(
    (r) => r.custom_id === paypalRefundAttemptCustomId(refundAId, 2),
  );
  assert.ok(attempt2Refund, "attempt-2 refund carrying attempt-2 custom_id must exist");

  const staleA1OkId = await createTaggedPayPalRefund(
    ppOrderA.captureId,
    "25.00",
    "COMPLETED",
    paypalRefundAttemptCustomId(refundAId, 1),
  );
  const staleA1FailId = await createTaggedPayPalRefund(
    ppOrderA.captureId,
    "25.00",
    "FAILED",
    paypalRefundAttemptCustomId(refundAId, 1),
  );

  const directRfAId = encodeOperationId({ kind: "refund", refundId: refundAId });
  const owningOpAId = encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: refundAId,
  });

  // Spy on gateway.retrieveRefund to prove pre-provider owning-op check blocks BEFORE any PayPal API call.
  let retrieveRefundCalls = 0;
  const realPpA = f.makePayPalGateway();
  f.registerGatewayOverride(f.ppMerchant.id, {
    ...realPpA,
    retrieveRefund: async (...args: Parameters<typeof realPpA.retrieveRefund>) => {
      retrieveRefundCalls++;
      return realPpA.retrieveRefund(...args);
    },
  } as unknown as PaymentGatewayPort);

  for (const [resolution, refId] of [
    ["confirm", staleA1OkId],
    ["mark_failed", attempt1RefundId],
    ["mark_failed", staleA1FailId],
    ["confirm", attempt2Refund.id],
  ] as const) {
    const res = await f.requestRecon(f.shopA.orgId, `/${directRfAId}/resolve`, {
      method: "POST",
      token: f.ownerAKey,
      idempotencyKey: randomUUID(),
      body: JSON.stringify({
        resolution,
        providerReferenceId: refId,
        reason: `Attempt direct ${resolution} while owning op is unresolved`,
      }),
    });
    assert.equal(res.status, 409, `Direct ${resolution} with ${refId} must reject 409 while owning op is unresolved: ${res.text}`);
    assert.ok(res.text.includes(owningOpAId), `409 should direct operator to owning operation ${owningOpAId}: ${res.text}`);
  }
  assert.equal(retrieveRefundCalls, 0, "pre-provider owning-op check must reject without calling PayPal");

  // Also verify owning op in state='sent' (active lease) AND state='confirmed' with nextDueAt != null both reject 409!
  await f.adminDb.update(providerOperations).set({
    state: "sent",
    leaseUntil: new Date(Date.now() + 60_000),
    nextDueAt: null,
  }).where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, refundAId)));
  const sentRes = await f.requestRecon(f.shopA.orgId, `/${directRfAId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "confirm",
      providerReferenceId: staleA1OkId,
      reason: "Attempt direct confirm while owning op is actively sent",
    }),
  });
  assert.equal(sentRes.status, 409, sentRes.text);
  assert.ok(sentRes.text.includes(owningOpAId));

  await f.adminDb.update(providerOperations).set({
    state: "confirmed",
    remoteId: attempt2Refund.id,
    leaseUntil: null,
    nextDueAt: new Date(f.now() + 60_000),
  }).where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, refundAId)));
  const dueRes = await f.requestRecon(f.shopA.orgId, `/${directRfAId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "confirm",
      providerReferenceId: attempt2Refund.id,
      reason: "Attempt direct confirm while owning op still has nextDueAt",
    }),
  });
  assert.equal(dueRes.status, 409, dueRes.text);
  assert.ok(dueRes.text.includes(owningOpAId));
  assert.equal(retrieveRefundCalls, 0);
  f.registerGatewayOverride(f.ppMerchant.id, null);

  // Verify owning op matched via remoteId = refund.providerRefundId (different operationKey) also rejects 409!
  const remoteOwnedRefundId = randomUUID();
  const remoteOwnedRef = await createTaggedPayPalRefund(
    ppOrderA.captureId,
    "10.00",
    "COMPLETED",
    paypalRefundAttemptCustomId(remoteOwnedRefundId, 1),
  );
  const foreignOpKey = `external_owner_${randomUUID()}`;
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: remoteOwnedRefundId,
    orderId: ppOrderA.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrderA.paymentId,
    providerRefundId: remoteOwnedRef,
    status: "pending",
    amountMinor: 1000n,
    createdAt: new Date(f.now()),
  });
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: foreignOpKey,
    operation: "refund",
    requestDigest: digest(["remote-owner", foreignOpKey]),
    state: "unknown",
    remoteId: remoteOwnedRef,
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const remoteOwnedDirectId = encodeOperationId({ kind: "refund", refundId: remoteOwnedRefundId });
  const remoteOwnedRes = await f.requestRecon(f.shopA.orgId, `/${remoteOwnedDirectId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Attempt direct confirm when remoteId is owned by unresolved op" }),
  });
  assert.equal(remoteOwnedRes.status, 409, remoteOwnedRes.text);
  assert.match(remoteOwnedRes.text, /unresolved operation/i);

  // (B) Even when the owning op is NO LONGER unresolved (state='refused', nextDueAt=null, remoteId=null at attempt 2
  //     with priorFailedRefundIds=[attempt1RefundId]), direct rf:<refundId> MUST still enforce current-attempt ownership:
  //     reject attempt-1 refund ID, attempt-1 tag, and attempt-3 tag on BOTH confirm and mark_failed,
  //     while accepting attempt 2's current-attempt FAILED tag on mark_failed!
  await f.adminDb.update(providerOperations).set({
    state: "refused",
    remoteId: null,
    lastErrorCode: PAYPAL_REFUND_FAILED_ERROR,
    leaseUntil: null,
    nextDueAt: null,
  }).where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, refundAId)));

  const a3FailId = await createTaggedPayPalRefund(
    ppOrderA.captureId,
    "25.00",
    "FAILED",
    paypalRefundAttemptCustomId(refundAId, 3),
  );
  const a2FailId = await createTaggedPayPalRefund(
    ppOrderA.captureId,
    "25.00",
    "FAILED",
    paypalRefundAttemptCustomId(refundAId, 2),
  );

  for (const [resolution, refId, desc] of [
    ["confirm", staleA1OkId, "confirm with attempt-1 tag when op is refused at attempt 2"],
    ["confirm", attempt2Refund.id, "confirm when owning op is already refused"],
    ["mark_failed", attempt1RefundId, "mark_failed with priorFailedRefundId from attempt 1"],
    ["mark_failed", staleA1FailId, "mark_failed with separate FAILED refund carrying attempt-1 tag"],
    ["mark_failed", a3FailId, "mark_failed with future attempt-3 tag"],
  ] as const) {
    const res = await f.requestRecon(f.shopA.orgId, `/${directRfAId}/resolve`, {
      method: "POST",
      token: f.ownerAKey,
      idempotencyKey: randomUUID(),
      body: JSON.stringify({ resolution, providerReferenceId: refId, reason: desc }),
    });
    assert.equal(res.status, 409, `Must reject ${desc}: ${res.text}`);
  }
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, refundAId)))[0].status, "pending");
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, ppOrderA.orderId)))[0].refundedMinor, 0n);

  // Current attempt-2 FAILED tag succeeds cleanly on mark_failed!
  const acceptA2Fail = await f.requestRecon(f.shopA.orgId, `/${directRfAId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "mark_failed",
      providerReferenceId: a2FailId,
      reason: "Mark failed using verified current attempt-2 refund",
    }),
  });
  assert.equal(acceptA2Fail.status, 200, acceptA2Fail.text);
  assert.equal(acceptA2Fail.json?.resolved, true);
  assert.equal(acceptA2Fail.json?.state, "refused");
  const [refundAFinal] = await f.adminDb.select().from(refunds).where(eq(refunds.id, refundAId));
  assert.equal(refundAFinal.status, "failed");
  assert.equal(refundAFinal.providerRefundId, a2FailId);

  // (C1) Competing active operation vs stale direct item under PG18 locks (TOCTOU):
  //      Direct pending PayPal refund starts with NO owning op, then an active owning op appears
  //      between retrieveRefund and withTx lock -> locked check returns 409 with zero mutation!
  const ppOrderC = await f.placePayPalOrder(10_000n);
  const raceRefundId = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: raceRefundId,
    orderId: ppOrderC.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrderC.paymentId,
    providerRefundId: null,
    status: "pending",
    amountMinor: 2000n,
    createdAt: new Date(f.now()),
  });
  const raceA1Ok = await createTaggedPayPalRefund(
    ppOrderC.captureId,
    "20.00",
    "COMPLETED",
    paypalRefundAttemptCustomId(raceRefundId, 1),
  );
  const raceDirectId = encodeOperationId({ kind: "refund", refundId: raceRefundId });

  const realPpC = f.makePayPalGateway();
  let injectedCompetingOp = false;
  f.registerGatewayOverride(f.ppMerchant.id, {
    ...realPpC,
    retrieveRefund: async (...args: Parameters<typeof realPpC.retrieveRefund>) => {
      const res = await realPpC.retrieveRefund(...args);
      if (!injectedCompetingOp) {
        injectedCompetingOp = true;
        await f.adminDb.insert(providerOperations).values({
          orgId: f.shopA.orgId,
          paymentProvider: "paypal",
          providerAccountId: f.ppRoute.accountId,
          merchantAccountId: f.ppRoute.merchantAccountId,
          operationKey: raceRefundId,
          operation: "refund",
          requestDigest: digest(["competing-active-op", raceRefundId]),
          state: "sent",
          remoteId: null,
          leaseUntil: new Date(Date.now() + 60_000),
          createdAt: new Date(f.now()),
          updatedAt: new Date(f.now()),
        });
      }
      return res;
    },
  } as unknown as PaymentGatewayPort);

  const raceRes = await f.requestRecon(f.shopA.orgId, `/${raceDirectId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "confirm",
      providerReferenceId: raceA1Ok,
      reason: "Stale direct confirm racing against competing active operation",
    }),
  });
  f.registerGatewayOverride(f.ppMerchant.id, null);
  assert.equal(raceRes.status, 409, raceRes.text);
  assert.match(raceRes.text, /unresolved operation/i);
  const [raceRefundAfter] = await f.adminDb.select().from(refunds).where(eq(refunds.id, raceRefundId));
  assert.equal(raceRefundAfter.status, "pending");
  assert.equal(raceRefundAfter.providerRefundId, null);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, ppOrderC.orderId)))[0].refundedMinor, 0n);

  // (C2) Competing attempt advancement under PG18 locks (TOCTOU):
  //      Historical owning op starts refused at attempt 1 (remoteId=null); between retrieveRefund and withTx,
  //      attempt advances 1 -> 2 (snapshot + attemptFence) -> locked check rejects attempt-1 tag with 409!
  const ppOrderC2 = await f.placePayPalOrder(10_000n);
  const driftRefundId = randomUUID();
  const driftDigest = digest(["drift-direct-op", driftRefundId]);
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: driftRefundId,
    orderId: ppOrderC2.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrderC2.paymentId,
    providerRefundId: null,
    status: "pending",
    amountMinor: 1500n,
    createdAt: new Date(f.now()),
  });
  await f.adminDb.insert(providerOperations).values({
    orgId: f.shopA.orgId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: driftRefundId,
    operation: "refund",
    requestDigest: driftDigest,
    state: "refused",
    remoteId: null,
    attemptFence: 1,
    lastErrorCode: PAYPAL_REFUND_FAILED_ERROR,
    leaseUntil: null,
    nextDueAt: null,
    createdAt: new Date(f.now()),
    updatedAt: new Date(f.now()),
  });
  const driftA1Fail = await createTaggedPayPalRefund(
    ppOrderC2.captureId,
    "15.00",
    "FAILED",
    paypalRefundAttemptCustomId(driftRefundId, 1),
  );
  const driftDirectId = encodeOperationId({ kind: "refund", refundId: driftRefundId });
  const realPpC2 = f.makePayPalGateway();
  let injectedAttemptDrift = false;
  f.registerGatewayOverride(f.ppMerchant.id, {
    ...realPpC2,
    retrieveRefund: async (...args: Parameters<typeof realPpC2.retrieveRefund>) => {
      const res = await realPpC2.retrieveRefund(...args);
      if (!injectedAttemptDrift) {
        injectedAttemptDrift = true;
        const at = new Date(f.now());
        await f.adminDb.insert(paymentSnapshots).values({
          orgId: f.shopA.orgId,
          id: digest(["paypal:refund:attempt_start", driftDigest, 2]).slice(0, 32),
          money: { kind: "paypal_refund_attempt", operationKey: driftRefundId, attempt: 2, priorFailedRefundId: driftA1Fail, startedAt: at.toISOString() },
          currency: "CAD",
          lines: [],
          tax: {},
          createdAt: at,
        });
        await f.adminDb.update(providerOperations)
          .set({ attemptFence: 2 })
          .where(and(eq(providerOperations.orgId, f.shopA.orgId), eq(providerOperations.operationKey, driftRefundId)));
      }
      return res;
    },
  } as unknown as PaymentGatewayPort);
  const driftRes = await f.requestRecon(f.shopA.orgId, `/${driftDirectId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "mark_failed",
      providerReferenceId: driftA1Fail,
      reason: "Attempt-1 direct mark_failed racing against attempt-2 advancement",
    }),
  });
  f.registerGatewayOverride(f.ppMerchant.id, null);
  assert.equal(driftRes.status, 409, driftRes.text);
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, driftRefundId)))[0].status, "pending");

  // (D) Valid current-attempt direct pending PayPal refund (with NO unresolved owning op) succeeds cleanly,
  //     and rejects attempt-2 tags when no owning op exists (active attempt = 1)!
  const ppOrderD = await f.placePayPalOrder(10_000n);
  const cleanRefundId = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: cleanRefundId,
    orderId: ppOrderD.orderId,
    paymentProvider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    providerPaymentId: ppOrderD.paymentId,
    providerRefundId: null,
    status: "pending",
    amountMinor: 2500n,
    createdAt: new Date(f.now()),
  });
  const cleanA2Ok = await createTaggedPayPalRefund(
    ppOrderD.captureId,
    "25.00",
    "COMPLETED",
    paypalRefundAttemptCustomId(cleanRefundId, 2),
  );
  const cleanA1Ok = await createTaggedPayPalRefund(
    ppOrderD.captureId,
    "25.00",
    "COMPLETED",
    paypalRefundAttemptCustomId(cleanRefundId, 1),
  );
  const cleanDirectId = encodeOperationId({ kind: "refund", refundId: cleanRefundId });

  const rejectWrongAttemptNoOp = await f.requestRecon(f.shopA.orgId, `/${cleanDirectId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "confirm",
      providerReferenceId: cleanA2Ok,
      reason: "Attempt-2 tag without an owning op must be rejected",
    }),
  });
  assert.equal(rejectWrongAttemptNoOp.status, 409, rejectWrongAttemptNoOp.text);

  const cleanConfirmRes = await f.requestRecon(f.shopA.orgId, `/${cleanDirectId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "confirm",
      providerReferenceId: cleanA1Ok,
      reason: "Valid current-attempt direct pending PayPal refund",
    }),
  });
  assert.equal(cleanConfirmRes.status, 200, cleanConfirmRes.text);
  assert.equal(cleanConfirmRes.json?.resolved, true);
  assert.equal(cleanConfirmRes.json?.state, "confirmed");
  assert.equal(cleanConfirmRes.json?.providerReferenceId, cleanA1Ok);
  const [cleanRefundAfter] = await f.adminDb.select().from(refunds).where(eq(refunds.id, cleanRefundId));
  assert.equal(cleanRefundAfter.status, "succeeded");
  assert.equal(cleanRefundAfter.providerRefundId, cleanA1Ok);
  assert.equal((await f.adminDb.select().from(orders).where(eq(orders.id, ppOrderD.orderId)))[0].refundedMinor, 2500n);
});

test("PG18: P2-4 reconciliation list returns per-item allowedResolutions and lastErrorCode distinguishing ordinary Braintree refunds from late-credit exceptions", async (t) => {
  const f = await reconciliationFixture(t, "pay_recon_p24_allowed_resolutions");
  const at = new Date(f.now());

  const btOrder = await f.placeBraintreeOrder(5000n);
  const ppOrder = await f.placePayPalOrder(5000n);

  // 1. Ordinary Braintree refund ops (lastErrorCode = null and lastErrorCode = braintree_ambiguous_refund)
  const btOrdRefundKey = `bt-p24-ord-refund-${randomUUID()}`;
  const btAmbRefundKey = `bt-p24-amb-refund-${randomUUID()}`;
  // 2. PayPal refund op, confirm op
  const ppRefundKey = `pp-p24-refund-${randomUUID()}`;
  const ppConfirmKey = `pp-p24-confirm-${randomUUID()}`;
  // 3. Stripe ops across all operation kinds
  const stripeOps = [
    { key: `st-p24-refund-${randomUUID()}`, operation: "refund", expected: ["mark_failed"] },
    { key: `st-p24-capture-${randomUUID()}`, operation: "capture", expected: ["confirm", "mark_failed"] },
    { key: `st-p24-order-capture-${randomUUID()}`, operation: "order_capture", expected: ["confirm", "mark_failed"] },
    { key: `st-p24-void-${randomUUID()}`, operation: "void", expected: ["confirm", "mark_failed"] },
    { key: `st-p24-order-void-${randomUUID()}`, operation: "order_void", expected: ["confirm", "mark_failed"] },
    { key: `st-p24-authorize-${randomUUID()}`, operation: "authorize", expected: ["confirm", "mark_failed"] },
    { key: `st-p24-chargeMit-${randomUUID()}`, operation: "chargeMit", expected: ["confirm", "mark_failed"] },
    { key: `st-p24-payment-${randomUUID()}`, operation: "payment", expected: ["confirm", "mark_failed"] },
    { key: `st-p24-refund-poll-${randomUUID()}`, operation: "refund_poll", expected: ["mark_failed"] },
    { key: `st-p24-credit-${randomUUID()}`, operation: "credit", expected: ["mark_failed"] },
    { key: `st-p24-unknown-op-${randomUUID()}`, operation: "custom_unknown_op", expected: [] },
  ] as const;

  await f.adminDb.insert(providerOperations).values([
    {
      orgId: f.shopA.orgId,
      paymentProvider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      operationKey: btOrdRefundKey,
      operation: "refund",
      requestDigest: digest(["p24", btOrdRefundKey]),
      state: "unknown",
      lastErrorCode: null,
      createdAt: at,
      updatedAt: at,
    },
    {
      orgId: f.shopA.orgId,
      paymentProvider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      operationKey: btAmbRefundKey,
      operation: "refund",
      requestDigest: digest(["p24", btAmbRefundKey]),
      state: "unknown",
      lastErrorCode: BRAINTREE_AMBIGUOUS_REFUND_ERROR,
      createdAt: at,
      updatedAt: at,
    },
    {
      orgId: f.shopA.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: ppRefundKey,
      operation: "refund",
      requestDigest: digest(["p24", ppRefundKey]),
      state: "unknown",
      lastErrorCode: PAYPAL_AMBIGUOUS_REFUND_ERROR,
      createdAt: at,
      updatedAt: at,
    },
    {
      orgId: f.shopA.orgId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      operationKey: ppConfirmKey,
      operation: "confirm",
      requestDigest: digest(["p24", ppConfirmKey]),
      state: "unknown",
      lastErrorCode: PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
      createdAt: at,
      updatedAt: at,
    },
    ...stripeOps.map((spec) => ({
      orgId: f.shopA.orgId,
      paymentProvider: "stripe" as const,
      providerAccountId: f.stripeAccount.id,
      merchantAccountId: f.stripeMerchant.id,
      operationKey: spec.key,
      operation: spec.operation,
      requestDigest: digest(["p24", spec.key]),
      state: "unknown",
      lastErrorCode: null,
      createdAt: at,
      updatedAt: at,
    })),
  ]);

  // Direct pending PayPal and Braintree external_refund items (lastErrorCode must be null).
  const ppExtRefundId = randomUUID();
  const btExtRefundId = randomUUID();
  await f.adminDb.insert(refunds).values([
    {
      orgId: f.shopA.orgId,
      id: ppExtRefundId,
      orderId: ppOrder.orderId,
      paymentProvider: "paypal",
      providerAccountId: f.ppRoute.accountId,
      merchantAccountId: f.ppRoute.merchantAccountId,
      providerPaymentId: ppOrder.paymentId,
      providerRefundId: `pp_ext_${randomUUID()}`,
      status: "pending",
      amountMinor: 500n,
      createdAt: at,
    },
    {
      orgId: f.shopA.orgId,
      id: btExtRefundId,
      orderId: btOrder.orderId,
      paymentProvider: "braintree",
      providerAccountId: f.btRoute.accountId,
      merchantAccountId: f.btRoute.merchantAccountId,
      providerPaymentId: btOrder.paymentId,
      providerRefundId: `bt_ext_${randomUUID()}`,
      status: "pending",
      amountMinor: 500n,
      createdAt: at,
    },
  ]);

  // Late-credit Braintree refund item (lastErrorCode = late_credit_after_failed_refund)
  const btLateCredit = (await f.fakeBraintree.transaction.refund(btOrder.paymentId, "7.00")).transaction!;
  f.fakeBraintree.settle(btLateCredit.id);
  const btLateRefundId = randomUUID();
  await f.adminDb.insert(refunds).values({
    orgId: f.shopA.orgId,
    id: btLateRefundId,
    orderId: btOrder.orderId,
    paymentProvider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    providerPaymentId: btOrder.paymentId,
    providerRefundId: btLateCredit.id,
    status: "failed",
    amountMinor: 700n,
    createdAt: at,
  });
  await f.adminDb.transaction((tx) => settleDirectRefund(tx, {
    kind: "refund",
    route: f.btRoute,
    version: 1,
    eventId: `p24-late:${randomUUID()}`,
    occurredAt: at.toISOString(),
    providerPaymentId: btOrder.paymentId,
    providerRefundId: btLateCredit.id,
    refund: { id: btLateCredit.id, paymentId: btOrder.paymentId, amount: { minor: 700n, currency: "CAD" }, status: "succeeded" },
  }, at));

  const listRes = await f.requestRecon(f.shopA.orgId, "", { method: "GET", token: f.ownerAKey });
  assert.equal(listRes.status, 200, listRes.text);
  const queue = listRes.json as unknown as ReconciliationListResponse;
  const byOpId = new Map(queue.items.map((item) => [item.operationId, item]));

  const btOrdOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: btOrdRefundKey,
  });
  const btOrdItem = byOpId.get(btOrdOpId);
  assert.ok(btOrdItem, "ordinary Braintree refund must appear in list");
  assert.equal(btOrdItem.lastErrorCode, null);
  assert.deepEqual(btOrdItem.allowedResolutions, ["bind_candidate", "mark_failed"]);

  const btAmbOpId = encodeOperationId({
    kind: "op",
    provider: "braintree",
    providerAccountId: f.btRoute.accountId,
    merchantAccountId: f.btRoute.merchantAccountId,
    operationKey: btAmbRefundKey,
  });
  const btAmbItem = byOpId.get(btAmbOpId);
  assert.ok(btAmbItem, "ambiguous Braintree refund must appear in list");
  assert.equal(btAmbItem.lastErrorCode, BRAINTREE_AMBIGUOUS_REFUND_ERROR);
  assert.deepEqual(btAmbItem.allowedResolutions, ["bind_candidate", "mark_failed"]);

  // Calling confirm on ordinary Braintree refund items MUST return 409!
  for (const opId of [btOrdOpId, btAmbOpId]) {
    const confirmOrdBt = await f.requestRecon(f.shopA.orgId, `/${opId}/resolve`, {
      method: "POST",
      token: f.ownerAKey,
      idempotencyKey: randomUUID(),
      body: JSON.stringify({ resolution: "confirm", reason: "Ordinary Braintree refund cannot be generically confirmed" }),
    });
    assert.equal(confirmOrdBt.status, 409, confirmOrdBt.text);
  }

  // Late-credit Braintree refund item includes confirm AND lastErrorCode = late_credit_after_failed_refund, and confirm succeeds!
  const btLateItem = queue.items.find((item) => item.lastErrorCode === LATE_CREDIT_AFTER_FAILED_REFUND_ERROR);
  assert.ok(btLateItem, "late-credit Braintree refund must appear in list");
  assert.equal(btLateItem.provider, "braintree");
  assert.equal(btLateItem.kind, "refund");
  assert.equal(btLateItem.lastErrorCode, LATE_CREDIT_AFTER_FAILED_REFUND_ERROR);
  assert.deepEqual(btLateItem.allowedResolutions, ["confirm", "bind_candidate", "mark_failed"]);
  const confirmLateBt = await f.requestRecon(f.shopA.orgId, `/${btLateItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({ resolution: "confirm", reason: "Confirm verified late Braintree credit" }),
  });
  assert.equal(confirmLateBt.status, 200, confirmLateBt.text);
  assert.equal((await f.adminDb.select().from(refunds).where(eq(refunds.id, btLateRefundId)))[0].status, "succeeded");

  // Verify PayPal refund, PayPal confirm, direct external_refund items, and Stripe operation kinds
  const ppRefundItem = byOpId.get(encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ppRefundKey,
  }));
  assert.ok(ppRefundItem);
  assert.equal(ppRefundItem.lastErrorCode, PAYPAL_AMBIGUOUS_REFUND_ERROR);
  assert.deepEqual(ppRefundItem.allowedResolutions, ["confirm", "bind_candidate", "mark_failed"]);

  const ppConfirmItem = byOpId.get(encodeOperationId({
    kind: "op",
    provider: "paypal",
    providerAccountId: f.ppRoute.accountId,
    merchantAccountId: f.ppRoute.merchantAccountId,
    operationKey: ppConfirmKey,
  }));
  assert.ok(ppConfirmItem);
  assert.equal(ppConfirmItem.lastErrorCode, PAYPAL_POST_CAPTURE_MISMATCH_ERROR);
  assert.deepEqual(ppConfirmItem.allowedResolutions, ["confirm", "refund_or_void", "mark_failed"]);

  const ppExtItem = byOpId.get(encodeOperationId({ kind: "refund", refundId: ppExtRefundId }));
  assert.ok(ppExtItem);
  assert.equal(ppExtItem.kind, "external_refund");
  assert.equal(ppExtItem.lastErrorCode, null);
  assert.deepEqual(ppExtItem.allowedResolutions, ["confirm", "mark_failed"]);

  const btExtItem = byOpId.get(encodeOperationId({ kind: "refund", refundId: btExtRefundId }));
  assert.ok(btExtItem);
  assert.equal(btExtItem.kind, "external_refund");
  assert.equal(btExtItem.lastErrorCode, null);
  assert.deepEqual(btExtItem.allowedResolutions, ["confirm", "mark_failed"]);

  for (const spec of stripeOps) {
    const item = byOpId.get(encodeOperationId({
      kind: "op",
      provider: "stripe",
      providerAccountId: f.stripeAccount.id,
      merchantAccountId: f.stripeMerchant.id,
      operationKey: spec.key,
    }));
    assert.ok(item, `Stripe ${spec.operation} item must appear in list`);
    assert.equal(item.lastErrorCode, null);
    assert.deepEqual(item.allowedResolutions, [...spec.expected], `allowedResolutions mismatch for stripe/${spec.operation}`);
  }
});
