// Opt-in verification of Stripe Tax standalone calculation, transaction recording, and idempotent partial reversal
// against the real Stripe API in TEST mode.
//
//   DATABASE_URL=postgres://... ARCHWAY_SECRETS_KEY=... node scripts/verify-tax-refund-stripe.ts --org <test-shop-uuid>
//   DATABASE_URL=postgres://... STRIPE_SECRET_KEY=sk_test_... node scripts/verify-tax-refund-stripe.ts
//
// Fixtures live in a throwaway local database dropped on exit. Live Stripe keys are always refused.
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { parseArgs } from "node:util";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../src/cart/cart.ts";
import { startCheckout } from "../src/checkout/start.ts";
import { STRIPE_CLIENT_CALL } from "../src/checkout/stripe.ts";
import type { StripePort } from "../src/checkout/stripe.ts";
import { recordSaleTax, reverseRefundTax } from "../src/checkout/tax-sale.ts";
import { fakeDeps, seedShop, testDatabase } from "../src/checkout/test-support.ts";
import { createDb, withTx } from "../src/db/client.ts";
import type { Db } from "../src/db/client.ts";
import { checkouts, orders, refunds, shops, variants } from "../src/db/schema.ts";
import { codeHash, issueGiftCard } from "../src/giftcards/store.ts";
import { paymentsFromSettings } from "../src/shop/payments.ts";
import { settingsFromEnv, shopSettings } from "../src/shop/settings.ts";
import type { TaxRegistrationPort } from "../src/tax/registrations.ts";
import { withShopPayments } from "./lib/stripe-env.ts";
import { tagStripePort } from "./verify/stripe-tag.ts";

export type TaxRefundAddress = {
  country: string;
  province: string;
  city: string;
  zip: string;
  address1: string;
};

export type VerificationCheck = {
  name: string;
  ok: boolean;
  detail: unknown;
};

export type TaxRefundVerificationDeps = {
  db: Db;
  stripe: StripePort;
  taxRegistrations?: TaxRegistrationPort;
  orgId: string;
  settlementCurrency?: string;
  address?: TaxRefundAddress;
  currency?: string;
};

const DEFAULT_ADDRESS: TaxRefundAddress = {
  country: "US",
  province: "CA",
  city: "San Francisco",
  zip: "94104",
  address1: "548 Market St",
};

const isTestStripeKey = (key?: string): boolean => /^[sr]k_test_/.test(key ?? "");

export async function runTaxRefundVerification(
  deps: TaxRefundVerificationDeps,
): Promise<{ checks: VerificationCheck[]; passed: boolean }> {
  const { db, taxRegistrations, orgId, settlementCurrency } = deps;
  const stripe = tagStripePort(deps.stripe, process.env.ARCHWAY_VALIDATION);
  const currency = (deps.currency ?? "USD").toUpperCase();
  const address = deps.address ?? DEFAULT_ADDRESS;
  const checks: VerificationCheck[] = [];
  const check = (name: string, ok: boolean, detail: unknown) => {
    checks.push({ name, ok, detail });
  };
  const made = { sessions: [] as string[], coupons: [] as string[] };

  try {
    // 1. Optional preflight checks against Stripe Tax settings and registrations.
    if (taxRegistrations) {
      const origin = await taxRegistrations.getOrigin();
      check("tax origin is active", origin.status === "active", {
        status: origin.status,
        country: origin.origin?.country ?? null,
        missingFields: origin.missingFields,
      });
      const { registrations } = await taxRegistrations.listRegistrations({ status: "active" });
      check("at least one active tax registration", registrations.length > 0, {
        count: registrations.length,
        jurisdictions: registrations.map((r) => (r.state ? `${r.country}-${r.state}` : r.country)),
      });
    }

    // 2. Seed a shop configured for Stripe Tax in the target currency and country.
    const shop = await seedShop(db, { orgId, stockA: 50 });
    await db.update(shops)
      .set({ taxMode: "stripe_tax", currency, country: address.country })
      .where(eq(shops.orgId, orgId));
    await db.update(variants)
      .set({ currency })
      .where(eq(variants.orgId, orgId));

    // 3. Issue a partial gift card so startCheckout runs the standalone calculateTax path.
    const giftCode = "VERIFYTAXR000001";
    await withTx(db, (tx) => issueGiftCard(
      tx,
      shop.orgId,
      {
        initialMinor: 500,
        currency,
        codeSha256: codeHash(giftCode),
        lastCharacters: giftCode.slice(-4),
        expiresAt: null,
        note: "tax refund verification",
      },
      "verify",
      randomUUIDv7(),
    ));

    // 4. Create a cart with a taxable shipping address and the partial gift card.
    const ctx = { ...shop.ctx, country: address.country };
    const { cart, userErrors } = await writeCart(ctx, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: shop.B.gid, quantity: 1 }],
        giftCardCodes: [giftCode],
        buyerIdentity: {
          email: "tax-verify@example.test",
          deliveryAddressPreferences: [
            {
              deliveryAddress: {
                country: address.country,
                province: address.province,
                city: address.city,
                zip: address.zip,
                address1: address.address1,
              },
            },
          ],
        },
      },
    });
    if (!cart) throw new Error(`cart creation failed: ${JSON.stringify(userErrors)}`);

    // 5. Start checkout and verify standalone tax calculation populated taxCalculationId and positive taxMinor.
    const checkoutDeps = fakeDeps(stripe, {
      checkoutUi: "elements",
      publicUrl: "https://verify.example.test",
      storefrontUrl: "https://shop.example.test",
      settlementCurrency,
      shippingCountries: [address.country],
    });
    const started = await startCheckout(db, { ...checkoutDeps, stripe }, cart.credentials.token, cart.credentials.key);
    const checkoutId = started.kind === "page"
      ? started.checkout.checkoutId
      : (await db.select({ id: checkouts.id }).from(checkouts)
        .where(and(eq(checkouts.orgId, orgId), eq(checkouts.cartId, cart.cart.id))))[0]?.id;
    const [checkout] = checkoutId
      ? await db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId)))
      : [];
    if (checkout?.stripeSessionId) made.sessions.push(checkout.stripeSessionId);
    if (checkout) made.coupons.push(`ck-${checkout.id}`);

    const taxMinor = checkout?.taxMinor ?? 0n;
    const hasCalculation = Boolean(checkout?.taxCalculationId) && taxMinor > 0n;
    check("checkout calculated tax via standalone calculation", hasCalculation, {
      checkoutId: checkout?.id ?? null,
      taxCalculationId: checkout?.taxCalculationId ?? null,
      taxMinor: taxMinor.toString(),
      totalMinor: checkout?.totalMinor?.toString() ?? null,
    });
    if (!checkout || !checkout.taxCalculationId) {
      return { checks, passed: checks.every((c) => c.ok) };
    }

    // 6. Simulate order completion and record the sale tax transaction via recordSaleTax.
    const orderId = randomUUIDv7();
    const shippingMinor = checkout.shippingMinor ?? 0n;
    const totalMinor = checkout.subtotalMinor - checkout.discountMinor + shippingMinor + taxMinor;
    const stripeAmountTotalMinor = totalMinor - checkout.giftCardMinor;
    await db.insert(orders).values({
      orgId,
      id: orderId,
      legacyId: 1000000000000001n,
      number: 1001,
      checkoutId: checkout.id,
      customerId: null,
      email: "tax-verify@example.test",
      currency,
      subtotalMinor: checkout.subtotalMinor,
      discountMinor: checkout.discountMinor,
      shippingMinor,
      taxMinor,
      totalMinor,
      stripeAmountTotalMinor,
      capturedMinor: totalMinor,
      refundedMinor: 0n,
      financialStatus: "paid",
      stripeCheckoutSessionId: checkout.stripeSessionId ?? `cs_verify_${checkout.id}`,
      placedAt: new Date(),
    });

    await recordSaleTax(db, stripe, orgId, checkout.id);
    const [recordedCheckout] = await db.select({ taxTransactionId: checkouts.taxTransactionId })
      .from(checkouts)
      .where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkout.id)));
    const taxTransactionId = recordedCheckout?.taxTransactionId ?? null;
    check("recordSaleTax stored taxTransactionId", Boolean(taxTransactionId), {
      orderId,
      taxTransactionId,
    });
    if (!taxTransactionId) {
      return { checks, passed: checks.every((c) => c.ok) };
    }

    const saleTx = await stripe.retrieveTaxTransactionLines(taxTransactionId, STRIPE_CLIENT_CALL);
    const saleTaxTotal = saleTx.lineItems.reduce((sum, l) => sum + l.amountTax, 0) + (saleTx.shippingAmountTax ?? 0);
    check("Stripe sale tax transaction has positive tax", saleTx.type === "transaction" && saleTaxTotal > 0, {
      id: saleTx.id,
      type: saleTx.type,
      saleTaxTotal,
      lineItems: saleTx.lineItems,
      shippingAmountTax: saleTx.shippingAmountTax,
    });

    // 7. Insert a succeeded partial refund, reverse tax via reverseRefundTax, and verify idempotency + negative reversed tax.
    const refundId = randomUUIDv7();
    const refundAmountMinor = totalMinor / 2n;
    await db.insert(refunds).values({
      orgId,
      id: refundId,
      orderId,
      amountMinor: refundAmountMinor,
      reason: "Tax refund verification",
      status: "succeeded",
    });

    await reverseRefundTax(db, stripe, orgId, orderId);
    const [refundRow] = await db.select({ taxReversalId: refunds.taxReversalId })
      .from(refunds)
      .where(and(eq(refunds.orgId, orgId), eq(refunds.id, refundId)));
    const taxReversalId = refundRow?.taxReversalId ?? null;
    check("reverseRefundTax stored taxReversalId", Boolean(taxReversalId), {
      refundId,
      refundAmountMinor: refundAmountMinor.toString(),
      taxReversalId,
    });
    if (!taxReversalId) {
      return { checks, passed: checks.every((c) => c.ok) };
    }

    const repeat = await stripe.reverseTax(
      taxTransactionId,
      Number(refundAmountMinor),
      `refund-${refundId}`,
      `tax-reversal-${refundId}`,
      STRIPE_CLIENT_CALL,
    );
    check("repeat reverseTax with same idempotency key returns same reversal id", repeat.id === taxReversalId, {
      first: taxReversalId,
      repeat: repeat.id,
    });

    const reversalTx = await stripe.retrieveTaxTransactionLines(taxReversalId, STRIPE_CLIENT_CALL);
    const reversedTaxTotal = reversalTx.lineItems.reduce((sum, l) => sum + l.amountTax, 0) + (reversalTx.shippingAmountTax ?? 0);
    check(
      "Stripe tax reversal references sale and has negative tax",
      reversalTx.type === "reversal" && reversalTx.originalTransaction === taxTransactionId && reversedTaxTotal < 0,
      {
        id: reversalTx.id,
        type: reversalTx.type,
        originalTransaction: reversalTx.originalTransaction,
        reversedTaxTotal,
        lineItems: reversalTx.lineItems,
        shippingAmountTax: reversalTx.shippingAmountTax,
      },
    );
  } finally {
    // 8. Clean up open Stripe checkout sessions and single-use coupons.
    for (const id of made.sessions) await stripe.expireSession(id, STRIPE_CLIENT_CALL).catch(() => {});
    for (const id of made.coupons) await stripe.deleteCoupon(id, STRIPE_CLIENT_CALL).catch(() => {});
  }

  return { checks, passed: checks.every((c) => c.ok) };
}

async function main() {
  const { values: { org, currency } } = parseArgs({
    options: {
      org: { type: "string" },
      currency: { type: "string" },
    },
  });

  const envSettings = settingsFromEnv(process.env);
  if (!org && !envSettings.stripe.secretKey) {
    console.error(
      "Provide either --org <test-shop-uuid> (with ARCHWAY_SECRETS_KEY) or STRIPE_SECRET_KEY=sk_test_... .\n" +
      "Examples:\n" +
      "  DATABASE_URL=postgres://... ARCHWAY_SECRETS_KEY=... node scripts/verify-tax-refund-stripe.ts --org <test-shop-uuid>\n" +
      "  DATABASE_URL=postgres://... STRIPE_SECRET_KEY=sk_test_... node scripts/verify-tax-refund-stripe.ts",
    );
    process.exit(1);
  }

  const url = process.env.DATABASE_URL;
  if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)) {
    throw new Error("Set DATABASE_URL to a local fixture database");
  }

  const runInThrowawayDb = async (opts: Omit<TaxRefundVerificationDeps, "db">) => {
    const t = await testDatabase("tax_refund_stripe");
    try {
      return await runTaxRefundVerification({ ...opts, db: t.db });
    } finally {
      await t.drop();
    }
  };

  let result: { checks: VerificationCheck[]; passed: boolean };

  if (org) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(org)) {
      throw new Error("Pass --org <test-shop-uuid>");
    }
    const { db, pool } = createDb(url);
    try {
      result = await withShopPayments(db, org, async (payments) => {
        const { secretKey, settlementCurrency } = shopSettings(org).stripe;
        if (payments.livemode || !payments.stripe || !isTestStripeKey(secretKey)) {
          throw new Error("Verification requires a test-mode Stripe key on the selected shop");
        }
        return runInThrowawayDb({
          stripe: payments.stripe,
          taxRegistrations: payments.taxRegistrations,
          orgId: org,
          settlementCurrency,
          currency,
        });
      });
    } finally {
      await pool.end();
    }
  } else {
    const envKey = envSettings.stripe.secretKey;
    if (!isTestStripeKey(envKey)) {
      throw new Error("Verification requires a test-mode Stripe key (sk_test_ or rk_test_); live keys are refused");
    }
    // Pass an empty env so ARCHWAY_ALLOW_LIVE_STRIPE can never enable live keys here.
    const payments = paymentsFromSettings(envSettings, {});
    if (payments.livemode || !payments.stripe) {
      throw new Error("Verification requires a test-mode Stripe key");
    }
    result = await runInThrowawayDb({
      stripe: payments.stripe,
      taxRegistrations: payments.taxRegistrations,
      orgId: randomUUID(),
      settlementCurrency: envSettings.stripe.settlementCurrency,
      currency,
    });
  }

  for (const c of result.checks) {
    console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}  ${JSON.stringify(c.detail)}`);
  }
  const passedCount = result.checks.filter((c) => c.ok).length;
  console.log(`\n${passedCount}/${result.checks.length} checks passed`);
  process.exit(result.passed ? 0 : 1);
}

if (import.meta.main) {
  await main();
}
