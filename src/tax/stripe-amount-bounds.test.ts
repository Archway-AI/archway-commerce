// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  CheckoutRefused,
  sessionParams,
  STRIPE_MAX_MINOR_AMOUNT,
  toStripeMinorAmount,
  type Created,
  type SnapshotLine,
} from "../checkout/start.ts";
import { CHECKOUT_CURRENCIES } from "../money/currencies.ts";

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
