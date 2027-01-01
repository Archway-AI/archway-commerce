import assert from "node:assert/strict";
import { randomBytes, randomUUID, randomUUIDv7 } from "node:crypto";
import { test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { adminRoutes } from "../admin/routes.ts";
import { checkoutDepsFor } from "../checkout/config.ts";
import { newCart, seedShop, testApp } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import {
  checkouts,
  inventoryReservations,
  orders,
  paymentAccounts,
  paymentSnapshots,
  paymentTransactions,
  providerOperations,
  refunds,
  shops,
} from "../db/schema.ts";
import { createKey, ROLE_PRESETS } from "../governance/keys.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { pollPayPalOperations } from "../ops/provider-replay-worker.ts";
import { createApp } from "../server.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { settingsFromEnv } from "../shop/settings.ts";
import { registerMerchantAccount, registerPaymentAccount } from "./accounts.ts";
import { braintreeGateway } from "./braintree-adapter.ts";
import { digest } from "./braintree-operations.ts";
import { pollBraintreeTransactions } from "./braintree-poller.ts";
import { FakeBraintree } from "./fake-braintree.ts";
import { FakePayPal } from "./fake-paypal.ts";
import {
  createPayPalGateway,
  PAYPAL_AMBIGUOUS_REFUND_ERROR,
  PAYPAL_POST_CAPTURE_MISMATCH_ERROR,
  RECONCILED_REFUND_FAILED_ERROR,
  RECONCILED_REFUND_PENDING_ERROR,
} from "./paypal-adapter.ts";
import { PayPalClient } from "./paypal-client.ts";
import type { PaymentGatewayPort } from "./port.ts";
import {
  encodeOperationId,
  listPaymentReconciliationItems,
  reconciliationAuditSnapshotId,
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

  const registryMap = (): Map<string, PaymentGatewayPort> => new Map<string, PaymentGatewayPort>([
    [ppMerchant.id, makePayPalGateway()],
    [btMerchant.id, btGateway],
  ]);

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
  assert.equal(f.fakePayPal.refunds.size, refundsBeforeReverse + 1);
  const [chkReverseAfter] = await f.adminDb.select().from(checkouts).where(and(eq(checkouts.orgId, f.shopA.orgId), eq(checkouts.id, chkReverse.id)));
  assert.equal(chkReverseAfter.status, "expired");
  const [resReverseAfter] = await f.adminDb.select().from(inventoryReservations).where(and(eq(inventoryReservations.orgId, f.shopA.orgId), eq(inventoryReservations.checkoutId, chkReverse.id)));
  assert.equal(resReverseAfter.status, "released");

  const stripeFailRes = await f.requestRecon(f.shopA.orgId, `/${stripeItem.operationId}/resolve`, {
    method: "POST",
    token: f.ownerAKey,
    idempotencyKey: randomUUID(),
    body: JSON.stringify({
      resolution: "mark_failed",
      reason: "Confirmed in Stripe dashboard that no refund was created",
    }),
  });
  assert.equal(stripeFailRes.status, 200, stripeFailRes.text);
  assert.equal(stripeFailRes.json?.state, "refused");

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
