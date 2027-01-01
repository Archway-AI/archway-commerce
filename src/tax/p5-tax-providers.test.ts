import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { completeDirectSession } from "../checkout/core.ts";
import { commitSale, recordSaleTax, sweepStripeTax } from "../checkout/tax-sale.ts";
import { replayStripeEvents } from "../ops/replay.ts";
import { FakeStripe, chargeObject, deliver, fakeDeps, refundHistory, stripeEvent, testApp, newCart, seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { checkouts, providerEvents, refunds, taxAccounts, shopSecretProposals, shopSecrets, shops, taxOperations } from "../db/schema.ts";
import { minorAsNumber } from "../money/money.ts";
import { registerTaxAccount } from "../payments/accounts.ts";
import { applySecret, applySettings, settingsPatch } from "../shop/admin.ts";
import { paymentsFromSettings } from "../shop/payments.ts";
import { sealSecret } from "../shop/secrets.ts";
import { loadShopSettings, SECRET_FIELDS, settingsFromEnv } from "../shop/settings.ts";
import { readSettingsPage } from "../shop/settings-pages.ts";
import { anrokTaxProvider } from "./anrok-adapter.ts";
import { avalaraTaxProvider } from "./avalara-adapter.ts";
import { FakeAnrok } from "./fake-anrok.ts";
import { FakeAvalara } from "./fake-avalara.ts";
import type { TaxProviderPort } from "./port.ts";

const options = { timeoutMs: 2000, retries: 1 } as const;
const address = { country: "CA", state: "ON", city: "Toronto", line1: "1 King", line2: null, postalCode: "M5V 2T6" };
const quote = {
  scope: "order", key: "quote", currency: "USD", taxDate: 1751328000, address, exempt: false,
  lines: [{ reference: "first", quantity: 2, amountMinor: 2200n }, { reference: "second", quantity: 1, amountMinor: 1100n }],
  shippingMinor: 550n,
};

type Provider = "avalara" | "anrok";
async function fixture(t: TestContext, provider: Provider) {
  const fake = provider === "avalara" ? new FakeAvalara() : new FakeAnrok();
  const url = await fake.start();
  t.after(() => fake.stop());
  const create = (baseUrl?: string, environment: "sandbox" | "production" = "sandbox") =>
    fake instanceof FakeAvalara
      ? avalaraTaxProvider({ ...fake.credentials, environment }, { baseUrl, env: {} })
      : anrokTaxProvider({ ...fake.credentials, environment }, { baseUrl, env: {} });
  return { fake, create, url, tax: create(url) };
}

for (const provider of ["avalara", "anrok"] as const) {
  test(`${provider} quotes exact line and shipping taxes and skips exempt and empty sales`, async t => {
    const { fake, tax } = await fixture(t, provider);
    assert.deepEqual(await tax.getTaxStatus(options), { ok: true, value: { state: "ready", reasonCode: null } });
    assert.equal(tax.manageRegistrations, undefined);
    if (fake instanceof FakeAvalara) {
      fake.active = false;
      assert.deepEqual(await tax.getTaxStatus(options), { ok: true, value: { state: "blocked", reasonCode: "settings_incomplete" } });
      fake.active = true;
    }
    for (const currency of ["USD", "JPY"]) {
      const result = await tax.calculateTax({ ...quote, currency, key: randomUUID() }, options);
      assert.ok(result.ok);
      assert.ok(result.value.calculationId);
      assert.equal(result.value.taxMinor, 385n);
      assert.deepEqual(result.value.lineTaxes, { first: 220n, second: 110n, shipping: 55n });
    }
    const calls: number = fake.calls;
    for (const input of [{ ...quote, exempt: true }, { ...quote, lines: [], shippingMinor: 0n }]) {
      assert.deepEqual(await tax.calculateTax(input, options), {
        ok: true, value: { taxMinor: 0n, calculationId: null, expiresAt: null },
      });
    }
    const collision = await tax.calculateTax({ ...quote, lines: [{ ...quote.lines[0], reference: "shipping" }] }, options);
    assert.deepEqual(collision, { ok: false, error: { kind: "provider", code: "invalid", unknown: false } });
    assert.equal(fake.calls, calls);
  });

  test(`${provider} quotes and commits tax inside inclusive amounts and credits a refund net with its tax stated (Stored-Net Rebuild Rule b)`, async t => {
    const { tax } = await fixture(t, provider);
    const sent: Record<string, unknown>[] = [];
    const fetch = globalThis.fetch;
    t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
      if (typeof init?.body === "string") sent.push(JSON.parse(init.body));
      return fetch(url, init);
    });
    const included = (body: Record<string, unknown>) => ((body.lines ?? body.lineItems) as Record<string, unknown>[]).map(l => l.taxIncluded ?? l.isTaxIncludedInAmount);
    const inclusive = { ...quote, inclusive: true };
    const quoted = await tax.calculateTax({ ...inclusive, key: randomUUID() }, options);
    assert.ok(quoted.ok);
    assert.equal(quoted.value.taxMinor, 350n, "the tax inside 33.00 of goods and 5.50 of shipping at 10%");
    assert.deepEqual(quoted.value.lineTaxes, { first: 200n, second: 100n, shipping: 50n });
    const sale = await tax.commitSaleTax({ key: `sale-${provider}`, orderId: "one", calculationId: "calc", snapshotId: "one", quote: inclusive, taxMinor: 350n }, options);
    assert.ok(sale.ok && sale.value.transactionId);
    assert.equal(sale.value.taxMinor, 350n);
    const credit = await tax.reverseTax({
      key: `credit-${provider}`, transactionId: sale.value.transactionId, refundId: "one", currency: "USD", quote: inclusive, refundDate: 1751414400,
      lines: [{ lineId: "first", netMinor: 1000n, taxMinor: 100n, ownTaxMinor: 100n }],
    }, options);
    assert.ok(credit.ok);
    assert.equal(credit.value.taxMinor, 100n, "the stated credit tax, not tax taken out of the net a second time");
    assert.ok(!("needsReconciliation" in credit.value));
    assert.deepEqual(sent.map(included), [[true, true, true], [true, true, true], [false]], "quote and sale send gross amounts; the credit sends net");
  });

  test(`${provider} guards live mode and classifies HTTP failures without retrying writes`, async t => {
    const { create, fake, tax } = await fixture(t, provider);
    assert.throws(() => create(undefined, "production"));
    assert.throws(() => create("https://example.invalid"));
    assert.throws(() => create("http://127.0.0.1:1234", "production"));
    fake.failNext = 503;
    assert.deepEqual(await tax.getTaxStatus(options), { ok: true, value: { state: "ready", reasonCode: null } });
    assert.equal(fake.calls, fake instanceof FakeAvalara ? 3 : 2);
    fake.failNext = 401;
    assert.deepEqual(await tax.getTaxStatus(options), { ok: true, value: { state: "blocked", reasonCode: "configuration" } });
    for (const [status, error] of [
      [401, { kind: "provider", code: "configuration", unknown: false }],
      [403, { kind: "provider", code: "configuration", unknown: false }],
      [409, { kind: "provider", code: "conflict", unknown: true }],
      [503, { kind: "retryable", code: "unavailable", outcome: "unknown" }],
      ["malformed", { kind: "provider", code: "malformed", unknown: true }],
      ["timeout", { kind: "retryable", code: "timeout", outcome: "unknown" }],
    ] as const) {
      fake.failNext = status;
      const calls: number = fake.calls;
      const result = await tax.calculateTax(quote, { ...options, timeoutMs: status === "timeout" ? 150 : 2000 });
      assert.deepEqual(result, { ok: false, error });
      assert.equal(fake.calls, calls + 1);
    }
  });

  test(`${provider} recovers a timed-out discounted sale and credits the original account after a switch under RLS`, async t => {
    const { fake, tax, create, url } = await fixture(t, provider);
    const other = await fixture(t, provider === "avalara" ? "anrok" : "avalara");
    const { admin, app: { db } } = await restrictedTestDatabase(t, "p5tax");
    const shop = await seedShop(admin.db);
    const { orgId } = shop;
    await withOrg(orgId, async () => {
      assert.ok(tax.accountRef);
      const account = await registerTaxAccount(db, orgId, { taxProvider: provider, accountRef: tax.accountRef });
      await db.update(shops).set({ taxProvider: provider, taxAccountId: account.id }).where(eq(shops.orgId, orgId));
      const cart = await newCart({ ...shop, ctx: { ...shop.ctx, db } },
        [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 1 }], ["SAVE10"]);
      const interrupted: TaxProviderPort = {
        ...tax,
        commitSaleTax(request) {
          fake.failNext = "timeout";
          return tax.commitSaleTax(request, { ...options, timeoutMs: 150 });
        },
      };
      const result = await completeDirectSession(db, {
        stripe: undefined, tax: interrupted, publicUrl: "http://shop.test", storefrontUrl: "http://shop.test",
        checkoutOrigin: "http://shop.test", checkoutUi: "elements", tag: { env: "test", host: "shop.test" },
      }, {
        ...cart, buyer: { email: "buyer@example.test" }, source: "acp", idempotencyKey: randomUUID(), payment: null,
        shippingAddress: address,
        charge: async ({ amountMinor }) => ({
          id: "direct-1", amount: minorAsNumber(amountMinor), amountReceived: minorAsNumber(amountMinor),
          currency: "cad", status: "succeeded", chargeId: null, clientSecret: null,
        }),
      });
      assert.equal(result.kind, "completed");
      const { order, checkoutId } = result;
      assert.equal(order.taxAccountId, account.id);
      assert.equal(order.taxMinor, 320n);
      assert.equal(order.totalMinor, 3520n);
      const [pending] = await db.select().from(taxOperations).where(eq(taxOperations.operation, "commit"));
      assert.equal(pending.state, "unknown");
      assert.equal(pending.lastErrorCode, "timeout");
      const parent = fake.sales.get(`tax-sale-${order.id}`);
      assert.ok(parent);

      // Even a valid provider must not post an old sandbox invoice to a live account.
      const before = fake.calls;
      await assert.rejects(recordSaleTax(db, { ...tax, live: true }, orgId, checkoutId), /environment mismatch/);
      const rotated = fake instanceof FakeAvalara
        ? avalaraTaxProvider({ ...fake.credentials, companyCode: "SECOND" }, { baseUrl: url })
        : anrokTaxProvider({ ...fake.credentials, apiKey: randomUUID() }, { baseUrl: url });
      assert.notEqual(rotated.accountRef, tax.accountRef);
      await assert.rejects(recordSaleTax(db, rotated, orgId, checkoutId), /principal mismatch/);
      assert.deepEqual(await sweepStripeTax(db, rotated, orgId), { sales: 0, refunds: 0, failed: 1 });
      // Simulate a multi-shop worker with access to this pending row and the
      // same provider principal configured for a different tenant.
      const foreign = { ...tax, orgId: randomUUID() };
      await assert.rejects(recordSaleTax(db, foreign, orgId, checkoutId), /shop mismatch/);
      assert.equal((await sweepStripeTax(db, foreign)).sales, 0);
      assert.equal((await sweepStripeTax(db, tax)).sales, 0);
      const liveAccount = await registerTaxAccount(db, orgId, { taxProvider: provider, accountRef: tax.accountRef, live: true });
      await assert.rejects(commitSale({ ...tax, live: true }, {
        db, orgId, taxProvider: provider, taxAccountId: liveAccount.id,
      }, order.id, "calc", checkoutId, order.currency, order.taxMinor), /mode mismatch|environment mismatch/);
      assert.equal(fake.calls, before);
      const next = await registerTaxAccount(db, orgId, { taxProvider: other.tax.id, accountRef: other.tax.accountRef! });
      await db.update(shops).set({ taxProvider: other.tax.id, taxAccountId: next.id }).where(eq(shops.orgId, orgId));
      await withTx(db, tx => applySettings(tx, orgId, { tax: { provider: other.tax.id } }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" }));
      // Build a fresh adapter so recovery cannot depend on a process-local quote cache.
      const original = create(url);
      assert.deepEqual(await sweepStripeTax(db, other.tax, orgId), { sales: 0, refunds: 0, failed: 0 });
      const sweep = () => sweepStripeTax(db, other.tax, orgId, id => id === provider ? original : undefined);
      assert.deepEqual(await sweep(), { sales: 1, refunds: 0, failed: 0 });
      const [checkout] = await db.select().from(checkouts).where(eq(checkouts.id, checkoutId));
      assert.equal(checkout.taxTransactionId, parent);
      const calls: number = fake.calls;
      await recordSaleTax(db, original, orgId, checkoutId);
      assert.equal(fake.calls, calls);
      assert.equal(fake.sales.size, 1);

      if (fake instanceof FakeAvalara) assert.deepEqual(fake.lookups, [`tax-sale-${order.id}`]);
      const id = randomUUID();
      const refundDate = new Date(checkout.createdAt);
      refundDate.setUTCDate(refundDate.getUTCDate() + 1);
      const [a, b] = result.lines;
      assert.ok(a.taxReference && b.taxReference);
      await db.insert(refunds).values({
        orgId, id, orderId: order.id, createdAt: refundDate, amountMinor: 880n, taxMinor: 80n, status: "succeeded",
        taxReversalLegs: [
          { transaction: parent, sourceEditId: null, amountMinor: "550", lines: [{ reference: a.taxReference, amountMinor: 500, taxMinor: 50 }] },
          { transaction: parent, sourceEditId: null, amountMinor: "330", lines: [{ reference: b.taxReference, amountMinor: 300, taxMinor: 30 }] },
        ],
      });
      const creditKey = `tax-reversal-${id}`;
      const beforeCredit = fake.calls;
      assert.equal((await sweepStripeTax(db, rotated, orgId)).failed, 1);
      assert.equal((await sweepStripeTax(db, foreign)).refunds, 0);
      assert.equal(fake.calls, beforeCredit);
      if (fake instanceof FakeAvalara) {
        fake.failNext = "timeout";
        const timeout: TaxProviderPort = {
          ...tax, reverseTax: request => tax.reverseTax(request, { ...options, timeoutMs: 150 }),
        };
        assert.deepEqual(await sweepStripeTax(db, timeout, orgId), { sales: 0, refunds: 0, failed: 1 });
        assert.equal(fake.credits.get(creditKey), parent);
        const [credit] = await db.select().from(taxOperations).where(eq(taxOperations.operationKey, creditKey));
        assert.equal(credit.state, "unknown");
        assert.equal(credit.lastErrorCode, "timeout");
        assert.deepEqual(fake.lastCredit, {
          date: refundDate.toISOString().slice(0, 10), taxDate: checkout.createdAt.toISOString().slice(0, 10),
        });
      } else fake.creditDrift = 1n;
      assert.deepEqual(await sweep(), { sales: 0, refunds: 1, failed: 0 });
      const settledCalls = fake.calls;
      assert.deepEqual(await sweep(), { sales: 0, refunds: 0, failed: 0 });
      assert.equal(fake.calls, settledCalls);
      assert.deepEqual([...fake.credits], [[`tax-reversal-${id}`, parent], [`tax-reversal-${id}-1`, parent]]);
      assert.equal(other.fake.calls, 0);
      const [refund] = await db.select().from(refunds).where(eq(refunds.id, id));
      assert.equal(refund.taxAccountId, account.id);
      assert.ok(refund.taxReversalLegs?.every(leg => leg.reversalId));
      if (fake instanceof FakeAvalara) {
        assert.equal(refund.taxReversalLegs?.[0].reversalId, fake.invoices.get(creditKey)?.id);
        assert.equal(fake.lookups.at(-1), creditKey);
      } else assert.equal(refund.taxReversalLegs?.[0].reversalId, creditKey);
      const rows = await db.select().from(taxOperations).orderBy(taxOperations.operation, taxOperations.operationKey);
      assert.deepEqual(rows.map(r => [r.operation, r.taxMinor]), [["commit", 320n], ["quote", 320n], ["reverse", provider === "anrok" ? 51n : 50n], ["reverse", provider === "anrok" ? 31n : 30n]]);
      for (const row of rows) {
        assert.equal(row.state, "confirmed");
        assert.equal(row.taxProvider, provider);
        assert.equal(row.taxAccountId, account.id);
        assert.ok(!JSON.stringify(row.receiptSnapshot).includes(address.line1));
      }

      // A bad AvaTax readback must not settle the leg. A larger Anrok variance
      // retains the remote credit for review without submitting it a second time.
      const disputed = randomUUID();
      const key = `tax-reversal-${disputed}`;
      await db.insert(refunds).values({
        orgId, id: disputed, orderId: order.id, amountMinor: 110n, taxMinor: 10n, status: "succeeded",
        taxReversalLegs: [{ transaction: parent, sourceEditId: null, amountMinor: "110",
          lines: [{ reference: a.taxReference, amountMinor: 100, taxMinor: 10 }] }],
      });
      if (fake instanceof FakeAvalara) {
        fake.invoices.set(key, { ...fake.invoices.get(creditKey), code: key, totalTax: 0 });
      } else fake.creditDrift = 2n;
      assert.equal((await sweep()).failed, 1);
      const [disputedOp] = await db.select().from(taxOperations).where(eq(taxOperations.operationKey, key));
      if (fake instanceof FakeAvalara) {
        assert.equal(disputedOp.state, "refused");
        assert.equal(disputedOp.lastErrorCode, "conflict");
        assert.equal(disputedOp.remoteId, null);
      } else {
        assert.equal(disputedOp.remoteId, key);
        assert.equal(disputedOp.taxMinor, 12n);
      }
      const afterDispute = fake.calls;
      await sweep();
      assert.equal(fake.calls, afterDispute);
      const [unsettled] = await db.select().from(refunds).where(eq(refunds.id, disputed));
      assert.equal(unsettled.taxReversalId, null);
    });
    await withOrg(randomUUID(), async () => assert.deepEqual(await db.select().from(taxOperations), []));
  });
}

test("AvaTax decimal tokens retain minor units beyond floating point precision", async t => {
  const { tax } = await fixture(t, "avalara");
  const result = await tax.calculateTax({ ...quote, shippingMinor: 0n,
    lines: [{ reference: "large", quantity: 1, amountMinor: 90071992547409930n }] }, options);
  assert.ok(result.ok);
  assert.equal(result.value.taxMinor, 9007199254740993n);
});

test("sealed credentials select each tax engine independently of Stripe and reject ambiguous environments", async t => {
  const previous = process.env.ARCHWAY_SECRETS_KEY;
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  t.after(() => {
    if (previous === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = previous;
  });
  const { admin, app: { db } } = await restrictedTestDatabase(t, "p5sealed");
  const { orgId } = await seedShop(admin.db);
  await withOrg(orgId, async () => {
    const experimentalEnv = { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" };
    await withTx(db, tx => applySettings(tx, orgId, {
      avalara: { accountId: "1234", companyCode: "SHOP", environment: "sandbox" },
      anrok: { environment: "sandbox" },
    }, experimentalEnv));
    for (const provider of ["avalara", "anrok"] as const) {
      const field = provider === "avalara" ? "licenseKey" : "apiKey";
      const name = `${provider}.${field}`;
      assert.ok(SECRET_FIELDS.has(name));
      const value = randomUUID();
      assert.throws(() => settingsPatch({ [provider]: { [field]: value } }));
      assert.throws(() => settingsPatch({ [provider]: { environment: "live" } }));
      const variable = `${provider.toUpperCase()}_ENVIRONMENT`;
      assert.equal(settingsFromEnv({ ...experimentalEnv, [variable]: "live" })[provider].environment, undefined);
      assert.equal(settingsFromEnv({ ...experimentalEnv, [variable]: "production" })[provider].environment, "production");
      await withTx(db, async tx => {
        await applySettings(tx, orgId, { tax: { provider } }, experimentalEnv);
        const proposal = sealSecret(orgId, name, value, randomUUID());
        await tx.insert(shopSecretProposals).values({ orgId, ...proposal });
        await applySecret(tx, orgId, { name, ref: proposal.ref }, experimentalEnv);
      });
      const [row] = await db.select().from(shopSecrets).where(eq(shopSecrets.name, name));
      assert.ok(row.ciphertext && !row.ciphertext.includes(value));
      const page = await readSettingsPage(db, orgId, "payment-provider", experimentalEnv);
      assert.equal(page.secrets[name], true);
      assert.ok(!Object.hasOwn(page.settings, name));
      assert.ok(!JSON.stringify(page).includes(value));
      const settings = await loadShopSettings(db, orgId);
      assert.ok((provider === "avalara" ? settings.avalara.licenseKey : settings.anrok.apiKey) === value);
      assert.equal(paymentsFromSettings(settings, {}).tax, undefined);
      const payments = paymentsFromSettings(settings, experimentalEnv);
      assert.equal(payments.stripe, undefined);
      assert.equal(payments.tax?.id, provider);
      assert.equal(payments.tax?.orgId, orgId);
      assert.throws(() => paymentsFromSettings(settings, experimentalEnv, [], randomUUID()), /different shop/);
      const routed = async () => db.select().from(taxAccounts).where(eq(taxAccounts.taxProvider, provider));
      const [principal] = await routed();
      assert.equal(principal.accountRef, payments.tax?.accountRef);
      if (provider === "avalara") assert.equal(principal.accountRef, "1234:SHOP");
      else assert.match(principal.accountRef, /^anrok-key-sha256:[0-9a-f]{24}$/);
      await withTx(db, tx => applySettings(tx, orgId, { tax: { provider } }, experimentalEnv));
      assert.deepEqual((await routed()).map(row => row.id), [principal.id]);
      const live = { ...settings, [provider]: { ...settings[provider], environment: "production" } };
      assert.equal(paymentsFromSettings(live, experimentalEnv).tax, undefined);
      assert.equal(paymentsFromSettings(live, { ...experimentalEnv, ARCHWAY_ALLOW_LIVE_PAYMENTS: "1" }).tax?.id, provider);
    }
    const switched = paymentsFromSettings(await loadShopSettings(db, orgId), experimentalEnv);
    assert.equal(switched.tax?.id, "anrok");
    assert.equal(switched.taxFor?.("avalara")?.id, "avalara");
  });
});

for (const provider of ["avalara", "anrok", "none"] as const) {
  test(`Stripe refund webhook and replay use the original Stripe Tax sale after switching to ${provider} under RLS`, async t => {
    const { admin, app: { db } } = await restrictedTestDatabase(t, "p5stripe");
    const shop = await seedShop(admin.db);
    const { orgId } = shop;
    const stripe = new FakeStripe();
    stripe.taxRateBps = 1000;
    const next = provider === "none" ? undefined : await fixture(t, provider);
    await withOrg(orgId, async () => {
      await withTx(db, tx => applySettings(tx, orgId, { commerce: { taxMode: "stripe_tax" }, tax: { provider: "stripe_tax" } }));
      // Exercise both legacy NULL routing and a registered Stripe Tax account.
      if (provider === "anrok") {
        const account = await registerTaxAccount(db, orgId, { taxProvider: "stripe_tax", accountRef: "acct_test" });
        await db.update(shops).set({ taxProvider: "stripe_tax", taxAccountId: account.id }).where(eq(shops.orgId, orgId));
      }
      const cart = await newCart({ ...shop, ctx: { ...shop.ctx, db } }, [{ variant: shop.A, quantity: 1 }]);
      const result = await completeDirectSession(db, fakeDeps(stripe), {
        ...cart, buyer: { email: "buyer@example.test" }, source: "acp", idempotencyKey: randomUUID(),
        payment: { kind: "card_token", cardToken: "tok_visa" }, shippingAddress: address,
      });
      assert.equal(result.kind, "completed");
      assert.equal(result.order.taxProvider, provider === "anrok" ? "stripe_tax" : null);
      assert.equal(result.order.taxMinor, 250n);
      const [checkout] = await db.select().from(checkouts).where(eq(checkouts.id, result.checkoutId));
      assert.equal(checkout.taxTransactionId, `tax_sale_${result.order.id}`);
      assert.ok(result.paymentIntentId);
      await withTx(db, tx => applySettings(tx, orgId, { tax: { provider } }, { ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "1" }));
      const tax = next?.tax ?? paymentsFromSettings(await loadShopSettings(db, orgId), {}).tax;
      assert.equal(tax?.id, provider);
      const deps = fakeDeps(stripe, { tax });
      const history = refundHistory();
      const paymentIntent = result.paymentIntentId;
      const refunded = (amountRefunded: number) => stripeEvent("charge.refunded", chargeObject({
        orgId, paymentIntent, id: result.order.stripeChargeId!, amountRefunded, refunds: history(paymentIntent, amountRefunded),
      }));
      assert.equal((await deliver(testApp(db, deps), orgId, refunded(550))).status, 200);
      assert.deepEqual(stripe.taxReversals.map(r => [r.transaction, r.amountMinor]), [[checkout.taxTransactionId, 550]]);

      const event = refunded(1650);
      await db.insert(providerEvents).values({ orgId, provider: "stripe", eventId: event.id, type: event.type, payload: event });
      const [replayed] = await replayStripeEvents(db, deps, { orgId, eventIds: [event.id] });
      assert.equal(replayed.result, "processed");
      assert.deepEqual(stripe.taxReversals.map(r => [r.transaction, r.amountMinor]),
        [[checkout.taxTransactionId, 550], [checkout.taxTransactionId, 1100]]);
      assert.equal(next?.fake.calls ?? 0, 0);
    });
  });
}

test("AvaTax duplicate recovery refuses inconsistent committed documents", async t => {
  const { fake, tax } = await fixture(t, "avalara");
  assert.ok(fake instanceof FakeAvalara);
  const sale = { key: "invoice", orderId: "one", calculationId: "quote", snapshotId: "one", quote, taxMinor: 385n };
  const invoice = await tax.commitSaleTax(sale, options);
  assert.ok(invoice.ok && invoice.value.transactionId);
  const credit = {
    key: "credit", transactionId: invoice.value.transactionId, refundId: "one", currency: "USD", quote,
    refundDate: 1751414400, lines: [{ lineId: "first", netMinor: 100n, taxMinor: 10n, ownTaxMinor: 10n }],
  };
  assert.ok((await tax.reverseTax(credit, options)).ok);
  for (const key of ["invoice", "credit"]) {
    const original = fake.invoices.get(key)!;
    const lines = original.lines as Record<string, unknown>[];
    for (const change of [
      { status: "Cancelled" }, { type: "SalesOrder" }, { currencyCode: "JPY" }, { totalTax: 0 },
      { lines: [{ ...lines[0], lineAmount: 0 }, ...lines.slice(1)] },
      { lines: [{ ...lines[0], lineNumber: "unknown" }, ...lines.slice(1)] },
    ]) {
      fake.invoices.set(key, { ...original, ...change });
      const result = key === "invoice" ? await tax.commitSaleTax(sale, options) : await tax.reverseTax(credit, options);
      assert.deepEqual(result, { ok: false, error: { kind: "provider", code: "conflict", unknown: false } });
      assert.equal(fake.lookups.at(-1), key);
    }
  }
});
