// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { randomUUID, randomUUIDv7 } from "node:crypto";
import { describe, test } from "node:test";
import {
  CheckoutRefused,
  sessionParams,
  STRIPE_MAX_MINOR_AMOUNT,
  toStripeMinorAmount,
  type Created,
  type SnapshotLine,
} from "../checkout/start.ts";
import {
  extractStripeReversalBreakdown,
  STRIPE_CLIENT_CALL,
  stripePort,
  TaxReconciliationError,
  type StripePort,
} from "../checkout/stripe.ts";
import { quoteStripeTax } from "../checkout/tax-quote.ts";
import { reconcileStripeReversalResponse } from "../checkout/tax-sale.ts";
import { CHECKOUT_CURRENCIES, CurrencyError } from "../money/currencies.ts";

const DEPS = {
  checkoutOrigin: "https://checkout.example.test",
  storefrontUrl: "https://store.example.test",
  cartUrl: "https://store.example.test/cart",
  checkoutUi: "hosted" as const,
  tag: { env: "test", host: "checkout.example.test" },
};

function line(overrides: Partial<SnapshotLine> = {}): SnapshotLine {
  return {
    lineId: "line-1",
    variantId: "var-1",
    productId: "prod-1",
    productTitle: "Widget",
    variantTitle: "Default Title",
    sku: "W-1",
    quantity: 1,
    unitMinor: "5000",
    discountMinor: "0",
    requiresShipping: false,
    attributes: [],
    taxable: true,
    allocations: [],
    ...overrides,
  };
}

function created(overrides: Partial<Created> = {}): Created {
  return {
    kind: "created",
    orgId: "org-1",
    cartId: "cart-1",
    checkoutId: "ck-1",
    currency: "USD",
    buyerEmail: "buyer@example.com",
    subtotalMinor: 5000n,
    discountMinor: 0n,
    shippingMinor: 0n,
    totalMinor: 5000n,
    discountCodes: [],
    shipping: false,
    offer: null,
    shipTo: [],
    taxMode: "none",
    shippingPhone: "DONT_INCLUDE",
    mode: "payment",
    shopCountry: "US",
    lines: [line()],
    expiresAt: new Date("2027-01-01T12:00:00Z"),
    ...overrides,
  };
}

describe("toStripeMinorAmount boundary enforcement across all 12 checkout currencies", () => {
  test("accepts 0n, 1n, and STRIPE_MAX_MINOR_AMOUNT for every checkout currency (case-insensitive)", () => {
    assert.equal(CHECKOUT_CURRENCIES.length, 12);
    for (const code of CHECKOUT_CURRENCIES) {
      assert.equal(toStripeMinorAmount(0n, code), 0, code);
      assert.equal(toStripeMinorAmount(1n, code), 1, code);
      assert.equal(toStripeMinorAmount(STRIPE_MAX_MINOR_AMOUNT, code), 99_999_999, code);
      assert.equal(toStripeMinorAmount(12345n, code.toLowerCase()), 12345, code);
      const params = sessionParams(created({
        currency: code,
        lines: [line({ unitMinor: STRIPE_MAX_MINOR_AMOUNT.toString() })],
        subtotalMinor: STRIPE_MAX_MINOR_AMOUNT,
        totalMinor: STRIPE_MAX_MINOR_AMOUNT,
      }), DEPS, undefined);
      assert.equal(params.line_items![0].price_data!.unit_amount, 99_999_999, code);
      assert.equal(params.line_items![0].price_data!.currency, code.toLowerCase(), code);
    }
  });

  test("rejects negative amounts, provider ceiling overflow, safe-integer overflow, and unsupported currencies", () => {
    for (const code of CHECKOUT_CURRENCIES) {
      for (const bad of [-1n, -100n, STRIPE_MAX_MINOR_AMOUNT + 1n, BigInt(Number.MAX_SAFE_INTEGER) + 1n, 10n ** 30n]) {
        assert.throws(
          () => toStripeMinorAmount(bad, code),
          (err: unknown) => err instanceof CheckoutRefused && err.reason === "unavailable",
          `${code} should reject ${bad.toString()}`,
        );
      }
    }
    for (const unsupported of ["JPY", "ISK", "BHD", "KWD", "XXX"]) {
      assert.throws(
        () => toStripeMinorAmount(1000n, unsupported),
        (err: unknown) => err instanceof CheckoutRefused && err.reason === "unavailable",
        `unsupported currency ${unsupported} should fail closed`,
      );
    }
  });

  test("sessionParams rejects overflowing line, multi-quantity extended, shipping, tip, and landed-cost amounts before serialization", () => {
    const tooBig = (STRIPE_MAX_MINOR_AMOUNT + 1n).toString();
    const hugeSafe = (BigInt(Number.MAX_SAFE_INTEGER) + 10n).toString();

    assert.throws(
      () => sessionParams(created({ lines: [line({ unitMinor: tooBig })], subtotalMinor: STRIPE_MAX_MINOR_AMOUNT + 1n, totalMinor: STRIPE_MAX_MINOR_AMOUNT + 1n }), DEPS, undefined),
      (err: unknown) => err instanceof CheckoutRefused && err.reason === "unavailable",
    );
    assert.throws(
      () => sessionParams(created({ lines: [line({ unitMinor: hugeSafe })], subtotalMinor: BigInt(hugeSafe), totalMinor: BigInt(hugeSafe) }), DEPS, undefined),
      (err: unknown) => err instanceof CheckoutRefused && err.reason === "unavailable",
    );
    assert.throws(
      () => sessionParams(created({ lines: [line({ unitMinor: "60000000", quantity: 2 })], subtotalMinor: 120_000_000n, totalMinor: 120_000_000n }), DEPS, undefined),
      (err: unknown) => err instanceof CheckoutRefused && err.reason === "unavailable",
    );
    assert.throws(
      () => sessionParams(created({
        lines: [line({ lineId: "l1", unitMinor: "60000000" }), line({ lineId: "l2", unitMinor: "60000000" })],
        subtotalMinor: 120_000_000n,
        totalMinor: 120_000_000n,
      }), DEPS, undefined),
      (err: unknown) => err instanceof CheckoutRefused && err.reason === "unavailable",
    );
    assert.throws(
      () => sessionParams(created({ tipMinor: STRIPE_MAX_MINOR_AMOUNT + 1n }), DEPS, undefined),
      (err: unknown) => err instanceof CheckoutRefused && err.reason === "unavailable",
    );
    assert.throws(
      () => sessionParams(created({ landedCostMinor: STRIPE_MAX_MINOR_AMOUNT + 1n }), DEPS, undefined),
      (err: unknown) => err instanceof CheckoutRefused && err.reason === "unavailable",
    );
    assert.throws(
      () => sessionParams(created({
        shipping: true,
        shipTo: ["US"],
        shippingMinor: STRIPE_MAX_MINOR_AMOUNT + 1n,
        offer: {
          destination: { country: "US", region: "NY" },
          countries: ["US"],
          regions: [],
          options: [{ id: "ship-1", title: "Freight", kind: "flat", amountMinor: tooBig, listMinor: tooBig }],
          discounts: [],
        },
      }), DEPS, undefined),
      (err: unknown) => err instanceof CheckoutRefused && err.reason === "unavailable",
    );
  });
});

describe("quoteStripeTax safe-integer and Stripe minor-unit bounds", () => {
  const baseAddress = { country: "US", state: "NY", postalCode: "10001", city: "New York", line1: "1 Main St" };

  test("rejects negative, provider-ceiling, safe-integer overflow, aggregate overflow, and unsupported currency before calling Stripe", async () => {
    let calls = 0;
    const stripe = {
      calculateTax: async () => {
        calls++;
        return { id: "taxcalc_should_not_run", amount_total: 0, lineTaxes: {} };
      },
    } as unknown as StripePort;

    const badAmounts = [-1n, STRIPE_MAX_MINOR_AMOUNT + 1n, BigInt(Number.MAX_SAFE_INTEGER) + 1n, 10n ** 30n];
    for (const bad of badAmounts) {
      await assert.rejects(
        () => quoteStripeTax(stripe, {
          currency: "USD",
          address: baseAddress,
          addressSource: "shipping",
          lines: [{ reference: "line-1", quantity: 1, amountMinor: bad }],
          shippingMinor: 0n,
        }),
        (err: unknown) => err instanceof CheckoutRefused && err.reason === "unavailable",
      );
      await assert.rejects(
        () => quoteStripeTax(stripe, {
          currency: "USD",
          address: baseAddress,
          addressSource: "shipping",
          lines: [{ reference: "line-1", quantity: 1, amountMinor: 1000n }],
          shippingMinor: bad,
        }),
        (err: unknown) => err instanceof CheckoutRefused && err.reason === "unavailable",
      );
    }

    await assert.rejects(
      () => quoteStripeTax(stripe, {
        currency: "USD",
        address: baseAddress,
        addressSource: "shipping",
        lines: [
          { reference: "l1", quantity: 1, amountMinor: 60_000_000n },
          { reference: "l2", quantity: 1, amountMinor: 60_000_000n },
        ],
        shippingMinor: 0n,
      }),
      (err: unknown) => err instanceof CheckoutRefused && err.reason === "unavailable",
    );

    await assert.rejects(
      () => quoteStripeTax(stripe, {
        currency: "JPY",
        address: baseAddress,
        addressSource: "shipping",
        lines: [{ reference: "l1", quantity: 1, amountMinor: 1000n }],
        shippingMinor: 0n,
      }),
      (err: unknown) => err instanceof CheckoutRefused && err.reason === "unavailable",
    );

    assert.equal(calls, 0, "overflowing or unsupported inputs must never reach Stripe");
  });

  test("validates returned provider totals and lineTaxes as safe integers and computes exact bigint tax", async () => {
    let sentAmount = -1;
    let sentShipping = -1;
    const okStripe = {
      calculateTax: async (params: { line_items: { amount: number }[]; shipping_cost?: { amount: number } }) => {
        sentAmount = params.line_items[0]!.amount;
        sentShipping = params.shipping_cost!.amount;
        return { id: "taxcalc_ok", amount_total: 10_500 + 840, lineTaxes: { "l1": 800 } };
      },
    } as unknown as StripePort;

    const quote = await quoteStripeTax(okStripe, {
      currency: "CAD",
      address: baseAddress,
      addressSource: "shipping",
      lines: [{ reference: "l1", quantity: 1, amountMinor: 10_000n }],
      shippingMinor: 500n,
    });
    assert.equal(sentAmount, 10_000);
    assert.equal(sentShipping, 500);
    assert.equal(quote.calculationId, "taxcalc_ok");
    assert.equal(quote.taxMinor, 840n);
    assert.deepEqual(quote.lineTaxes, { l1: 800n });

    const unsafeReturnStripe = {
      calculateTax: async () => ({ id: "taxcalc_bad", amount_total: Number.MAX_SAFE_INTEGER + 2, lineTaxes: {} }),
    } as unknown as StripePort;
    await assert.rejects(
      () => quoteStripeTax(unsafeReturnStripe, {
        currency: "CAD",
        address: baseAddress,
        addressSource: "shipping",
        lines: [{ reference: "l1", quantity: 1, amountMinor: 1000n }],
        shippingMinor: 0n,
      }),
      (err: unknown) => err instanceof CurrencyError,
    );
  });
});

describe("Stripe Tax reversal provider breakdown extraction and reconciliation", () => {
  test("stripePort.reverseTax expands line_items, extracts exclusive/inclusive/shipping/paginated provider amounts, and flags minimal stubs as unverified", async () => {
    const writes: { path: string; body: URLSearchParams }[] = [];
    const stripe = stripePort("sk_test_unused", {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const path = url.pathname;
        const body = new URLSearchParams(String(init?.body ?? ""));
        if (init?.method === "POST") writes.push({ path, body });
        if (path.endsWith("/sale_exc/line_items")) {
          return Response.json({ object: "list", has_more: false, data: [{ id: "li_1", reference: "mug", tax_behavior: "exclusive" }] });
        }
        if (path.endsWith("/sale_inc/line_items")) {
          return Response.json({ object: "list", has_more: false, data: [{ id: "li_2", reference: "tea", tax_behavior: "inclusive" }] });
        }
        if (path.endsWith("/create_reversal")) {
          const orig = body.get("original_transaction");
          if (orig === "sale_exc") {
            return Response.json({
              id: "rev_exc",
              line_items: {
                object: "list",
                has_more: true,
                data: [{ id: "rli_1", reference: "mug", amount: -500, amount_tax: -50, tax_behavior: "exclusive" }],
              },
              shipping_cost: { amount: -200, amount_tax: -20, tax_behavior: "exclusive" },
            });
          }
          if (orig === "sale_inc") {
            return Response.json({
              id: "rev_inc",
              line_items: {
                object: "list",
                has_more: false,
                data: [{ id: "rli_2", reference: "tea", amount: -550, amount_tax: -50, tax_behavior: "inclusive" }],
              },
              shipping_cost: null,
            });
          }
          return Response.json({ id: "rev_minimal" });
        }
        if (path.endsWith("/rev_exc/line_items")) {
          return Response.json({
            object: "list",
            has_more: false,
            data: [
              { id: "rli_1", reference: "mug", amount: -500, amount_tax: -50, tax_behavior: "exclusive" },
              { id: "rli_2", reference: "lid", amount: -100, amount_tax: -10, tax_behavior: "exclusive" },
            ],
          });
        }
        throw new Error(`Unexpected Stripe path ${path}`);
      },
    });

    const exc = await stripe.reverseTax("sale_exc", 550, "ref-exc", "key-exc", STRIPE_CLIENT_CALL, [{ reference: "mug", amountMinor: 500, taxMinor: 50 }]);
    assert.equal(writes[0]!.body.get("expand[0]"), "line_items");
    assert.deepEqual(exc, {
      id: "rev_exc",
      lines: [
        { reference: "mug", amountMinor: 500, taxMinor: 50 },
        { reference: "lid", amountMinor: 100, taxMinor: 10 },
      ],
      shippingTaxMinor: 20,
      taxMinor: 80,
      providerBreakdownVerified: true,
    });

    const inc = await stripe.reverseTax("sale_inc", 550, "ref-inc", "key-inc", STRIPE_CLIENT_CALL, [{ reference: "tea", amountMinor: 500, taxMinor: 50 }]);
    assert.deepEqual(inc, {
      id: "rev_inc",
      lines: [{ reference: "tea", amountMinor: 500, taxMinor: 50 }],
      taxMinor: 50,
      providerBreakdownVerified: true,
    });

    const minimal = await stripe.reverseTax("sale_stub", 550, "ref-stub", "key-stub", STRIPE_CLIENT_CALL);
    assert.deepEqual(minimal, { id: "rev_minimal", providerBreakdownVerified: false });

    assert.throws(
      () => extractStripeReversalBreakdown({
        id: "rev_bad_num",
        line_items: { data: [{ reference: "mug", amount: -500.5, amount_tax: -50, tax_behavior: "exclusive" }] },
      }),
      TaxReconciliationError,
    );
  });

  test("reconcileStripeReversalResponse persists provider-returned amounts, flags total/per-line discrepancies, and marks minimal stubs unverified", () => {
    const matched = reconcileStripeReversalResponse(
      {
        id: "rev_match",
        lines: [{ reference: "mug", amountMinor: 500, taxMinor: 50 }],
        taxMinor: 50,
        providerBreakdownVerified: true,
      },
      { lines: [{ reference: "mug", amountMinor: 500, taxMinor: 50 }], taxMinor: 50n },
    );
    assert.equal(matched.providerBreakdownVerified, true);
    assert.equal(matched.needsReconciliation, false);
    assert.equal(matched.taxMinor, 50n);
    assert.deepEqual(matched.lines, [{ reference: "mug", amountMinor: 500, taxMinor: 50 }]);
    assert.deepEqual(matched.lineTaxes, { mug: 50n });

    const totalMismatch = reconcileStripeReversalResponse(
      {
        id: "rev_drift",
        lines: [{ reference: "mug", amountMinor: 470, taxMinor: 80 }],
        taxMinor: 80,
        providerBreakdownVerified: true,
      },
      { lines: [{ reference: "mug", amountMinor: 500, taxMinor: 50 }], taxMinor: 50n },
    );
    assert.equal(totalMismatch.providerBreakdownVerified, true);
    assert.equal(totalMismatch.needsReconciliation, true);
    assert.equal(totalMismatch.taxMinor, 80n, "must preserve provider-returned tax rather than substituting local expectation");
    assert.deepEqual(totalMismatch.lines, [{ reference: "mug", amountMinor: 470, taxMinor: 80 }]);
    assert.match(totalMismatch.discrepancy ?? "", /returned 80 tax \(expected 50\)/);

    const lineShift = reconcileStripeReversalResponse(
      {
        id: "rev_shift",
        lines: [
          { reference: "taxable", amountMinor: 500, taxMinor: 30 },
          { reference: "exempt", amountMinor: 500, taxMinor: 20 },
        ],
        taxMinor: 50,
        providerBreakdownVerified: true,
      },
      {
        lines: [
          { reference: "taxable", amountMinor: 500, taxMinor: 50 },
          { reference: "exempt", amountMinor: 500, taxMinor: 0 },
        ],
        taxMinor: 50n,
      },
    );
    assert.equal(lineShift.providerBreakdownVerified, true);
    assert.equal(lineShift.needsReconciliation, true);
    assert.match(lineShift.discrepancy ?? "", /mismatched per-line breakdown/);

    const fallback = reconcileStripeReversalResponse(
      { id: "rev_stub", providerBreakdownVerified: false },
      { lines: [{ reference: "mug", amountMinor: 500, taxMinor: 50 }], taxMinor: 50n },
    );
    assert.equal(fallback.providerBreakdownVerified, false);
    assert.equal(fallback.needsReconciliation, false);
    assert.equal(fallback.taxMinor, 50n);
  });
});

if (process.env.DATABASE_URL) {
  describe("PG18 reverseRefundTax provider breakdown persistence and mismatch flagging", () => {
    test("persists provider-returned reversal lines on match and flags + preserves actual provider breakdown on discrepancy", async () => {
      const { and, eq } = await import("drizzle-orm");
      const { checkouts, orderLines, orders, refunds, shops, variants } = await import("../db/schema.ts");
      const { withTx } = await import("../db/client.ts");
      const { withOrg } = await import("../db/org-scope.ts");
      const { writeCart } = await import("../cart/cart.ts");
      const { startCheckout } = await import("../checkout/start.ts");
      const { deliver, fakeDeps, sessionObject, stripeEvent } = await import("../checkout/test-support.ts");
      const { codeHash, issueGiftCard } = await import("../giftcards/store.ts");
      const { orderWorld } = await import("../orders/test-support.ts");
      const { assessOrderTaxSplit } = await import("../orders/tax-split-flag.ts");
      const { reverseRefundTax } = await import("../checkout/tax-sale.ts");
      const { settleBackgroundEmails } = await import("../email/deliver.ts");

      const w = await orderWorld("taxrevprov", { stockA: 20 });
      try {
        const { orgId } = w.shop;
        await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, orgId));
        w.stripe.taxRateBps = 1000;
        await w.db.update(variants).set({ priceMinor: 8000n, taxable: true }).where(and(eq(variants.orgId, orgId), eq(variants.id, w.shop.A.id)));
        await w.db.update(variants).set({ priceMinor: 2000n, taxable: false }).where(and(eq(variants.orgId, orgId), eq(variants.id, w.shop.B.id)));

        const makeMixedOrder = async (codeSuffix: string, email: string) => {
          const rawCode = `GIFT-PROV-${codeSuffix}-0001`;
          await withTx(w.db, (tx) => issueGiftCard(tx, orgId, {
            initialMinor: 500, currency: "CAD", codeSha256: codeHash(rawCode.replace(/-/g, "")), lastCharacters: "0001", expiresAt: null, note: null,
          }, "test", randomUUIDv7()));
          const made = await writeCart(w.shop.ctx, {
            kind: "create",
            input: {
              lines: [
                { merchandiseId: w.shop.A.gid, quantity: 1 },
                { merchandiseId: w.shop.B.gid, quantity: 1 },
              ],
              giftCardCodes: [rawCode],
              buyerIdentity: { email, deliveryAddressPreferences: [{ deliveryAddress: { address1: "1 King St", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 2T6" } }] },
            },
          });
          assert.deepEqual(made.userErrors, []);
          const started = await withOrg(orgId, () => startCheckout(w.db, { ...fakeDeps(w.stripe), stripe: w.stripe }, made.cart!.credentials.token, made.cart!.credentials.key));
          assert.equal(started.kind, "page");
          const [ck] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, started.checkout.checkoutId)));
          const completed = stripeEvent("checkout.session.completed", sessionObject({
            checkoutId: ck.id, orgId, sessionId: ck.stripeSessionId!,
            amountTotal: Number(ck.totalMinor! - ck.giftCardMinor), paymentIntent: `pi_prov_${randomUUID().slice(0, 8)}`, email,
          }));
          assert.equal((await deliver(w.app, orgId, completed)).status, 200);
          const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, ck.id)));
          const lines = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
          return { order, ordA: lines.find((l) => l.variantId === w.shop.A.id)!, ordB: lines.find((l) => l.variantId === w.shop.B.id)! };
        };

        const withReverseTax = (reverseTax: StripePort["reverseTax"]): StripePort =>
          new Proxy(w.stripe, {
            get(target, prop, receiver) {
              if (prop === "reverseTax") return reverseTax;
              const value = Reflect.get(target, prop, receiver);
              return typeof value === "function" ? value.bind(target) : value;
            },
          });

        // Case 1: Provider returns a disagreeing reversal breakdown (reverses 200 tax on exempt line instead of 0).
        const { order: orderBad, ordB: ordBBad } = await makeMixedOrder("BAD1", "prov-bad@example.com");
        w.stripe.failReverseTax = true;
        try {
          await w.ok("POST", `/orders/${orderBad.id}/refunds`, {
            refundLineItems: [{ lineItemId: ordBBad.id, quantity: 1 }],
            reason: "Exempt item refund with provider tax mismatch",
          }, 201);
        } finally {
          w.stripe.failReverseTax = false;
        }
        const disagreeingStripe = withReverseTax(async (_tx, _amt, _ref, _key, _opts, lines) => ({
          id: "taxrev_disagree_1",
          lines: (lines ?? []).map((l) => ({ reference: l.reference, amountMinor: l.amountMinor - 200, taxMinor: l.taxMinor + 200 })),
          taxMinor: (lines ?? []).reduce((s, l) => s + l.taxMinor, 0) + 200,
          providerBreakdownVerified: true,
        }));
        await assert.rejects(
          () => withOrg(orgId, () => reverseRefundTax(w.db, disagreeingStripe, orgId, orderBad.id)),
          TaxReconciliationError,
        );
        const badRefunds = await w.db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, orderBad.id)));
        const flaggedLeg = badRefunds.flatMap((r) => r.taxReversalLegs ?? []).find((l) => l.reversalId === "taxrev_disagree_1");
        assert.ok(flaggedLeg, "committed provider reversal ID must be persisted even on discrepancy");
        assert.equal(flaggedLeg.needsReconciliation, true);
        assert.ok(flaggedLeg.lines?.some((l) => l.taxMinor > 0), "persisted leg lines must hold Stripe's actual returned tax, not local 0");
        const [flaggedOrder] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderBad.id)));
        assert.match(flaggedOrder.attentionReason ?? "", /reconciliation required/);
        const badAssessment = await withTx(w.db, (tx) => assessOrderTaxSplit(tx, flaggedOrder), { orgId });
        assert.equal(badAssessment.verified, false);

        // Case 2: Provider returns exact matching breakdown -> persists provider lines and clears TAX_SPLIT_FLAG.
        const { order: orderGood, ordB: ordBGood } = await makeMixedOrder("OK01", "prov-ok@example.com");
        w.stripe.failReverseTax = true;
        try {
          await w.ok("POST", `/orders/${orderGood.id}/refunds`, {
            refundLineItems: [{ lineItemId: ordBGood.id, quantity: 1 }],
            reason: "Exempt item refund with verified provider breakdown",
          }, 201);
        } finally {
          w.stripe.failReverseTax = false;
        }
        let revSeq = 0;
        const agreeingStripe = withReverseTax(async (_tx, _amt, _ref, _key, _opts, lines) => ({
          id: `taxrev_verified_${++revSeq}`,
          lines: (lines ?? []).map((l) => ({ ...l })),
          taxMinor: (lines ?? []).reduce((s, l) => s + l.taxMinor, 0),
          providerBreakdownVerified: true,
        }));
        await withOrg(orgId, () => reverseRefundTax(w.db, agreeingStripe, orgId, orderGood.id));
        const [verifiedOrder] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderGood.id)));
        assert.equal(verifiedOrder.attentionReason, null);
        const goodAssessment = await withTx(w.db, (tx) => assessOrderTaxSplit(tx, verifiedOrder), { orgId });
        assert.deepEqual(goodAssessment, { verified: true, status: "verified", reason: "provider_per_line_reversals" });

        // Case 3 (H5-3): Minimal unverified stub ({ id } only, no breakdown) MUST persist providerBreakdownVerified: false and NEVER clear TAX_SPLIT_FLAG.
        const { order: orderStub, ordB: ordBStub } = await makeMixedOrder("STUB", "prov-stub@example.com");
        w.stripe.failReverseTax = true;
        try {
          await w.ok("POST", `/orders/${orderStub.id}/refunds`, {
            refundLineItems: [{ lineItemId: ordBStub.id, quantity: 1 }],
            reason: "Exempt item refund with minimal unverified stub",
          }, 201);
        } finally {
          w.stripe.failReverseTax = false;
        }
        let stubSeq = 0;
        const minimalStubStripe = withReverseTax(async () => ({ id: `taxrev_minimal_stub_${++stubSeq}` }));
        await withOrg(orgId, () => reverseRefundTax(w.db, minimalStubStripe, orgId, orderStub.id));
        const stubRefunds = await w.db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, orderStub.id)));
        const stubLegs = stubRefunds.flatMap((r) => (r.taxReversalLegs ?? []) as Array<{ providerBreakdownVerified?: boolean; reversalId?: string }>);
        assert.ok(stubLegs.length > 0 && stubLegs.every((l) => l.reversalId && l.providerBreakdownVerified === false));
        const [stubOrder] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderStub.id)));
        assert.ok(stubOrder.attentionReason?.includes("Tax split not verified at Stripe"), "minimal stub must NEVER clear TAX_SPLIT_FLAG");
        const stubAssessment = await withTx(w.db, (tx) => assessOrderTaxSplit(tx, stubOrder), { orgId });
        assert.equal(stubAssessment.verified, false);

        // Case 4 (H5-1): Durable replay from cm__tax_operations.receipt_snapshot restores providerBreakdownVerified, lines, and needsReconciliation without re-calling Stripe.
        const { taxAccounts, taxOperations } = await import("../db/schema.ts");
        const { TAX_SPLIT_FLAG } = await import("../money/tax-split.ts");
        const taxAccountId = randomUUIDv7();
        await w.db.insert(taxAccounts).values({
          orgId,
          id: taxAccountId,
          taxProvider: "stripe_tax",
          accountRef: "acct_durable_replay_test",
          live: false,
          active: true,
        });

        // 4a. Matching durable replay: commit receipt_snapshot, reset refund leg state as if crashed pre-write, replay with throwing Stripe -> clears TAX_SPLIT_FLAG cleanly!
        const { order: orderReplayOk, ordB: ordBReplayOk } = await makeMixedOrder("RPOK", "prov-rpok@example.com");
        await w.db.update(orders).set({ taxProvider: "stripe_tax", taxAccountId }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderReplayOk.id)));
        w.stripe.failReverseTax = true;
        try {
          await w.ok("POST", `/orders/${orderReplayOk.id}/refunds`, {
            refundLineItems: [{ lineItemId: ordBReplayOk.id, quantity: 1 }],
            reason: "Durable replay match test",
          }, 201);
        } finally {
          w.stripe.failReverseTax = false;
        }
        let replaySeq = 0;
        const replayAgreeStripe = withReverseTax(async (_tx, _amt, _ref, _key, _opts, lines) => ({
          id: `taxrev_replay_ok_${++replaySeq}`,
          lines: (lines ?? []).map((l) => ({ ...l })),
          taxMinor: (lines ?? []).reduce((s, l) => s + l.taxMinor, 0),
          providerBreakdownVerified: true,
        }));
        await withOrg(orgId, () => reverseRefundTax(w.db, replayAgreeStripe, orgId, orderReplayOk.id));
        const opsAfterFirst = await w.db.select().from(taxOperations).where(and(eq(taxOperations.orgId, orgId), eq(taxOperations.taxAccountId, taxAccountId)));
        assert.ok(opsAfterFirst.some((op) => op.state === "confirmed" && (op.receiptSnapshot as Record<string, unknown>)?.providerBreakdownVerified === true));
        // Simulate crash between taxOperation commit and refund leg persistence.
        const replayRefunds = await w.db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, orderReplayOk.id)));
        for (const r of replayRefunds) {
          const strippedLegs = (r.taxReversalLegs ?? []).map(({ sourceEditId, transaction, amountMinor, paymentIntent }) => ({
            sourceEditId,
            transaction,
            amountMinor,
            ...(paymentIntent !== undefined ? { paymentIntent } : {}),
          }));
          await w.db.update(refunds).set({ taxReversalId: null, taxReversalLegs: strippedLegs })
            .where(and(eq(refunds.orgId, orgId), eq(refunds.id, r.id)));
        }
        await w.db.update(orders).set({ attentionReason: TAX_SPLIT_FLAG }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderReplayOk.id)));
        const throwingStripe = withReverseTax(async () => {
          throw new Error("Stripe must NOT be called during durable taxOperation replay");
        });
        await withOrg(orgId, () => reverseRefundTax(w.db, throwingStripe, orgId, orderReplayOk.id));
        const [replayedOrderOk] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderReplayOk.id)));
        assert.equal(replayedOrderOk.attentionReason, null, "durable replay must restore providerBreakdownVerified & lines from receipt_snapshot and clear TAX_SPLIT_FLAG");
        const replayedRefundsOk = await w.db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, orderReplayOk.id)));
        assert.ok(replayedRefundsOk.every((r) => (r.taxReversalLegs as Array<{ providerBreakdownVerified?: boolean; lines?: unknown[] }>)?.every((l) => l.providerBreakdownVerified === true && Boolean(l.lines?.length))));

        // 4b. Discrepancy durable replay: receipt_snapshot has needsReconciliation=true -> replay persists leg.reversalId, leg.needsReconciliation, leg.lines & flags order without calling Stripe!
        const { order: orderReplayBad, ordB: ordBReplayBad } = await makeMixedOrder("RPBD", "prov-rpbd@example.com");
        await w.db.update(orders).set({ taxProvider: "stripe_tax", taxAccountId }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderReplayBad.id)));
        w.stripe.failReverseTax = true;
        try {
          await w.ok("POST", `/orders/${orderReplayBad.id}/refunds`, {
            refundLineItems: [{ lineItemId: ordBReplayBad.id, quantity: 1 }],
            reason: "Durable replay mismatch test",
          }, 201);
        } finally {
          w.stripe.failReverseTax = false;
        }
        const replayDisagreeStripe = withReverseTax(async (_tx, _amt, _ref, _key, _opts, lines) => ({
          id: "taxrev_replay_bad_1",
          lines: (lines ?? []).map((l) => ({ reference: l.reference, amountMinor: l.amountMinor - 150, taxMinor: l.taxMinor + 150 })),
          taxMinor: (lines ?? []).reduce((s, l) => s + l.taxMinor, 0) + 150,
          providerBreakdownVerified: true,
        }));
        await assert.rejects(
          () => withOrg(orgId, () => reverseRefundTax(w.db, replayDisagreeStripe, orgId, orderReplayBad.id)),
          TaxReconciliationError,
        );
        const replayBadRefunds = await w.db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, orderReplayBad.id)));
        for (const r of replayBadRefunds) {
          const strippedLegs = (r.taxReversalLegs ?? []).map(({ sourceEditId, transaction, amountMinor, paymentIntent }) => ({
            sourceEditId,
            transaction,
            amountMinor,
            ...(paymentIntent !== undefined ? { paymentIntent } : {}),
          }));
          await w.db.update(refunds).set({ taxReversalId: null, taxReversalLegs: strippedLegs })
            .where(and(eq(refunds.orgId, orgId), eq(refunds.id, r.id)));
        }
        await w.db.update(orders).set({ attentionReason: null }).where(and(eq(orders.orgId, orgId), eq(orders.id, orderReplayBad.id)));
        await assert.rejects(
          () => withOrg(orgId, () => reverseRefundTax(w.db, throwingStripe, orgId, orderReplayBad.id)),
          TaxReconciliationError,
        );
        const replayedBadAfter = await w.db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, orderReplayBad.id)));
        const replayedBadLeg = (replayedBadAfter.flatMap((r) => r.taxReversalLegs ?? []) as Array<{ reversalId?: string; needsReconciliation?: boolean; providerBreakdownVerified?: boolean; lines?: Array<{ taxMinor: number }> }>)
          .find((l) => l.reversalId === "taxrev_replay_bad_1");
        assert.ok(replayedBadLeg, "durable mismatch replay must restore reversalId from receipt_snapshot");
        assert.equal(replayedBadLeg.needsReconciliation, true);
        assert.equal(replayedBadLeg.providerBreakdownVerified, true);
        assert.ok(replayedBadLeg.lines?.some((l) => l.taxMinor === 150));
        const [replayedOrderBad] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderReplayBad.id)));
        assert.match(replayedOrderBad.attentionReason ?? "", /reconciliation required/);

        // Case 5 (H5-2): Multi-leg flat/shipping reversals compare summed provider tax across legs instead of false-mismatching leg 0 against total refund.taxMinor.
        const multiOkOrder = await w.place([{ variant: w.shop.A, quantity: 1 }], { tax: 300 });
        const multiOkRefundId = randomUUIDv7();
        await w.db.insert(refunds).values({
          orgId,
          id: multiOkRefundId,
          orderId: multiOkOrder.id,
          amountMinor: 3300n,
          shippingMinor: 0n,
          taxMinor: 300n,
          status: "succeeded",
          taxReversalId: null,
          taxReversalLegs: [
            { sourceEditId: null, transaction: "tax_sale_multi_ok_0", amountMinor: "1100" },
            { sourceEditId: null, transaction: "tax_sale_multi_ok_1", amountMinor: "2200" },
          ],
        });
        const multiOkStripe = withReverseTax(async (tx) => {
          if (tx === "tax_sale_multi_ok_0") {
            return {
              id: "taxrev_multi_ok_0",
              lines: [{ reference: "a", amountMinor: 1000, taxMinor: 100 }],
              taxMinor: 100,
              providerBreakdownVerified: true,
            };
          }
          return {
            id: "taxrev_multi_ok_1",
            lines: [{ reference: "b", amountMinor: 2000, taxMinor: 200 }],
            taxMinor: 200,
            providerBreakdownVerified: true,
          };
        });
        await withOrg(orgId, () => reverseRefundTax(w.db, multiOkStripe, orgId, multiOkOrder.id));
        const [multiOkRefundAfter] = await w.db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.id, multiOkRefundId)));
        assert.equal(multiOkRefundAfter.taxReversalId, "taxrev_multi_ok_1");
        assert.equal(multiOkRefundAfter.taxReversalLegs?.every((l) => l.reversalId && !l.needsReconciliation), true);
        const [multiOkOrderAfter] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, multiOkOrder.id)));
        assert.equal(multiOkOrderAfter.attentionReason, null);

        // Multi-leg flat/shipping mismatch: leg 0 (100) + leg 1 (250) = 350 !== 300 -> flags reconciliation required & throws!
        const multiBadOrder = await w.place([{ variant: w.shop.A, quantity: 1 }], { tax: 300 });
        const multiBadRefundId = randomUUIDv7();
        await w.db.insert(refunds).values({
          orgId,
          id: multiBadRefundId,
          orderId: multiBadOrder.id,
          amountMinor: 3300n,
          shippingMinor: 0n,
          taxMinor: 300n,
          status: "succeeded",
          taxReversalId: null,
          taxReversalLegs: [
            { sourceEditId: null, transaction: "tax_sale_multi_bad_0", amountMinor: "1100" },
            { sourceEditId: null, transaction: "tax_sale_multi_bad_1", amountMinor: "2200" },
          ],
        });
        const multiBadStripe = withReverseTax(async (tx) => {
          if (tx === "tax_sale_multi_bad_0") {
            return {
              id: "taxrev_multi_bad_0",
              lines: [{ reference: "a", amountMinor: 1000, taxMinor: 100 }],
              taxMinor: 100,
              providerBreakdownVerified: true,
            };
          }
          return {
            id: "taxrev_multi_bad_1",
            lines: [{ reference: "b", amountMinor: 1950, taxMinor: 250 }],
            taxMinor: 250,
            providerBreakdownVerified: true,
          };
        });
        await assert.rejects(
          () => withOrg(orgId, () => reverseRefundTax(w.db, multiBadStripe, orgId, multiBadOrder.id)),
          TaxReconciliationError,
        );
        const [multiBadRefundAfter] = await w.db.select().from(refunds).where(and(eq(refunds.orgId, orgId), eq(refunds.id, multiBadRefundId)));
        assert.equal(multiBadRefundAfter.taxReversalId, null);
        assert.equal(multiBadRefundAfter.taxReversalLegs?.every((l) => l.reversalId && l.needsReconciliation === true), true);
        const [multiBadOrderAfter] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, multiBadOrder.id)));
        assert.match(multiBadOrderAfter.attentionReason ?? "", /returned 350 tax \(expected 300\)/);
      } finally {
        await settleBackgroundEmails();
        await w.done();
      }
    });
  });
}
