import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { newCart } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkouts, paymentTransactions, providerOperations, subscriptionContracts, subscriptionCycleCharges } from "../db/schema.ts";
import { runDueMitCycles } from "../subscriptions/mit-scheduler.ts";
import { fixture } from "../subscriptions/p2c-support.ts";
import { saveVaultedPaymentMethod } from "../subscriptions/payment-methods.ts";
import { retirePaymentAccount } from "./accounts.ts";
import { authorizeNetGateway } from "./authorizenet-adapter.ts";
import { FakeAuthorizeNet } from "./fake-authorizenet.ts";
import { FakeNmi } from "./fake-nmi.ts";
import { nmiGateway } from "./nmi-adapter.ts";
import type { Result } from "./port.ts";

export const options = { timeoutMs: 4000, retries: 0 } as const;
export const amount = { currency: "CAD", minor: 1234n };
export async function value<T>(result: Result<T>) {
  const r = await result;
  assert.ok(r.ok, r.ok ? "" : r.error.code);
  return r.value;
}

export async function setup(t: TestContext, provider: "nmi" | "authorizenet") {
  const f = await fixture(t, provider);
  const { route, admin, shop, orgId, db, customerId, consent, contract } = f;
  const nmi = new FakeNmi("test-key", "fixture");
  const auth = new FakeAuthorizeNet();
  let time = new Date();
  const now = () => time;
  const transport = { fetch: provider === "nmi" ? nmi.fetch : auth.fetch };
  const opts = { fetch: (url: Parameters<typeof fetch>[0], init?: RequestInit) => transport.fetch(url, init), now };
  const gateway = provider === "nmi" ?
    nmiGateway(db, route, { securityKey: "test-key", environment: "sandbox", currency: "CAD" }, opts) :
    authorizeNetGateway(db, route, { apiLoginId: "test-login", transactionKey: "test-key", environment: "sandbox", currency: "CAD" }, opts);
  const writes = () => provider === "nmi" ? nmi.writes : auth.calls.filter(n => n.startsWith("create")).length;
  const token = () => provider === "nmi" ? randomUUID() :
    JSON.stringify({ dataDescriptor: "COMMON.ACCEPT.INAPP.PAYMENT", dataValue: randomUUID() });
  async function open(capture: "manual" | "auto" = "auto", consentId?: string) {
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
    const checkoutId = randomUUID();
    await admin.insert(checkouts).values({ orgId, id: checkoutId, cartId: cart.id, cartVersion: 1, lines: [],
      subtotalMinor: amount.minor, totalMinor: amount.minor, currency: amount.currency, checkoutHandle: randomUUID(),
      paymentProvider: provider, providerAccountId: route.accountId, merchantAccountId: route.merchantAccountId,
      expiresAt: new Date(time.getTime() + 600000) });
    const session = await value(gateway.createSession({ key: randomUUID(), checkoutId, amount, method: "embedded", capture,
      returnUrl: "https://example.test", snapshotId: checkoutId, consentId }, options));
    return { key: randomUUID(), sessionId: session.id, token: token() };
  }
  async function op(key: string) {
    return (await admin.select().from(providerOperations).where(eq(providerOperations.operationKey, key)))[0];
  }
  async function prepareRenewal() {
    time = f.now;
    const p = await open("auto", consent.id);
    await value(gateway.confirm(p, options));
    const vault = await value(gateway.vault({ key: randomUUID(), sessionId: p.sessionId, consentId: consent.id }, options));
    assert.ok(vault.networkTxId && vault.customerId && vault.methodId);
    const method = await withOrg(orgId, () => db.transaction(tx => saveVaultedPaymentMethod(tx, orgId, route, {
      customerId, consentId: consent.id, verified: true, verifiedAt: time, providerCustomerId: vault.customerId,
      providerPaymentMethodId: vault.methodId, networkTxId: vault.networkTxId, brand: "visa", last4: "4242", expMonth: 12, expYear: 2035,
    })));
    await admin.update(subscriptionContracts).set({ customerPaymentMethodId: method.id,
      providerPaymentMethodId: method.providerPaymentMethodId, providerCustomerId: method.providerCustomerId })
      .where(eq(subscriptionContracts.id, contract.id));
    return p;
  }
  async function renew() {
    const p = await prepareRenewal();
    await runDueMitCycles(db, orgId, new Map([[route.merchantAccountId, gateway]]), time);
    assert.equal((await admin.select().from(subscriptionCycleCharges))[0].claimState, "paid");
    assert.equal(JSON.stringify(await admin.select().from(providerOperations)).includes(p.token), false);
  }
  return { ...f, gateway, transport, writes, open, op, prepareRenewal, renew, nmi, auth, advance(ms: number) { time = new Date(time.getTime() + ms); } };
}

export async function exercise(t: TestContext, provider: "nmi" | "authorizenet") {
  const { gateway, open, nmi, auth, admin, writes, op, renew, db, route } = await setup(t, provider);
  const build = (currency: string, live: boolean) => provider === "nmi"
    ? nmiGateway(db, { ...route, live }, { securityKey: "test-key", environment: live ? "production" : "sandbox", currency }, { env: {} })
    : authorizeNetGateway(db, { ...route, live }, { apiLoginId: "test-login", transactionKey: "test-key",
        environment: live ? "production" : "sandbox", currency }, { env: {} });
  assert.throws(() => build("CAD", true));
  assert.throws(() => build("KWD", false));
  if (provider === "nmi") assert.deepEqual(build("JPY", false).capabilities.supportedCurrencies, ["JPY"]);
  else assert.throws(() => build("JPY", false));
  assert.equal(gateway.capabilities.supportsPayoutSync, false);
  assert.ok(gateway.finance);
  assert.equal(await value(gateway.finance.getBalance(options)), null);
  const p = await open("manual");
  assert.equal((await gateway.confirm(p, { ...options, retries: 1 })).ok, false);
  assert.equal(writes(), 0);
  const a = await value(gateway.confirm(p, options));
  assert.equal(a.state, "authorized");
  assert.deepEqual(await value(gateway.confirm(p, options)), a);
  assert.equal((await gateway.confirm({ ...p, key: randomUUID() }, options)).ok, false);
  assert.equal(writes(), 1);
  const paymentId = a.paymentId!;
  assert.equal(gateway.capabilities.supportsFinalPartialCapture, false);
  assert.equal((await gateway.capture({ key: randomUUID(), paymentId, amount: { ...amount, minor: 1000n } }, options)).ok, false);
  assert.equal(writes(), 1);
  const captured = amount;
  const capture = await value(gateway.capture({ key: randomUUID(), paymentId, amount: captured }, options));
  assert.equal(capture.state, "paid");
  assert.deepEqual((await value(gateway.retrievePayment(paymentId, options))).amount, captured);
  assert.deepEqual((await value(gateway.findOperation(p.key, options)))?.amount, captured);
  const request = { key: randomUUID(), paymentId, amount: { ...amount, minor: 245n } };
  if (provider === "authorizenet") {
    const r = await gateway.refund({ ...request, key: randomUUID() }, options);
    assert.ok(!r.ok && r.error.code === "unsupported");
    auth.settle();
  } else nmi.settle(paymentId);
  const partial = await value(gateway.refund(request, options));
  assert.equal(partial.status, "pending");
  assert.deepEqual(await value(gateway.refund(request, options)), partial);
  if (provider === "authorizenet") auth.settle();
  else nmi.settle(partial.id);
  assert.deepEqual(await value(gateway.findOperation(request.key, options)), { ...partial, status: "succeeded" });
  const other = await value(gateway.confirm(await open("manual"), options));
  assert.equal((await value(gateway.void({ key: randomUUID(), paymentId: other.paymentId! }, options))).state, "voided");
  const lost = await open();
  (provider === "nmi" ? nmi : auth).timeoutNext = true;
  assert.equal((await gateway.confirm(lost, options)).ok, false);
  assert.equal((await op(lost.key)).state, "unknown");
  const count = writes();
  assert.equal((await gateway.confirm(lost, options)).ok, false);
  assert.equal((await gateway.confirm({ ...lost, key: randomUUID() }, options)).ok, false);
  if (provider === "authorizenet") auth.settle();
  const adopted = await value(gateway.findOperation(lost.key, options));
  assert.ok(adopted && "state" in adopted && adopted.state === "paid");
  assert.equal((await op(lost.key)).remoteId, adopted.paymentId);
  assert.equal(writes(), count);
  assert.equal((await admin.select().from(paymentTransactions)).length, 0);
  await renew();
  const concurrent = await open();
  const start = writes();
  const attempts = await Promise.all([gateway.confirm(concurrent, options),
    gateway.confirm({ ...concurrent, key: randomUUID() }, options)]);
  assert.equal(attempts.filter(a => a.ok).length, 1);
  assert.equal(writes(), start + 1);
  const unused = await open();
  const before = writes();
  await withOrg(randomUUID(), async () => {
    assert.equal((await gateway.confirm(unused, options)).ok, false);
    assert.equal((await gateway.retrievePayment(paymentId, options)).ok, false);
  });
  await retirePaymentAccount(admin, route.orgId, route.accountId);
  assert.equal((await gateway.confirm(unused, options)).ok, false);
  assert.equal((await value(gateway.retrievePayment(paymentId, options))).state, "paid");
  assert.equal(writes(), before);
}
