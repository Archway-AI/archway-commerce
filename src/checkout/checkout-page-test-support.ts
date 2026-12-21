import { checkoutPage } from "./checkout-page.ts";
import type { PageContext } from "./checkout-page.ts";
import type { Created } from "./start.ts";

/** One Tee (20.00) shipped by "Courier" (5.00) to Canada; `subscription` puts it on a weekly plan. */
export function fixture(mode: "payment" | "subscription"): Created {
  return {
    kind: "created", orgId: "00000000-0000-4000-8000-000000000001", cartId: "00000000-0000-4000-8000-000000000002", checkoutId: "00000000-0000-4000-8000-000000000003",
    currency: "CAD", buyerEmail: "ada@example.com", subtotalMinor: 2000n, discountMinor: 0n, shippingMinor: 500n, totalMinor: 2500n, discountCodes: [], shipping: true,
    offer: { destination: { country: "CA", region: null }, countries: ["CA"], regions: [], discounts: [],
      options: [{ id: "00000000-0000-4000-8000-000000000004", title: "Courier", kind: "flat", amountMinor: "500", listMinor: "500" }] },
    shipTo: ["CA"],
    taxMode: "none", shippingPhone: "DONT_INCLUDE", mode, shopCountry: "CA", deliveryAddress: null, agentSource: null, agentProfileUrl: null,
    expiresAt: new Date(Date.UTC(2027, 0, 1)), attributes: [],
    lines: [{
      lineId: "line-1", variantId: "00000000-0000-4000-8000-000000000005", productId: "00000000-0000-4000-8000-000000000006", productTitle: "Tee", variantTitle: "Small",
      sku: null, quantity: 1, unitMinor: "2000", discountMinor: "0", requiresShipping: true, attributes: [], allocations: [],
      ...(mode === "subscription" ? { sellingPlan: { id: "plan-1", name: "Every week", groupName: "Subscribe and save", billingInterval: "WEEK", billingIntervalCount: 1, deliveryInterval: "WEEK", deliveryIntervalCount: 1 } } : {}),
    }],
  } as Created;
}

export const render = (mode: "payment" | "subscription", checkout = fixture(mode), context: Partial<PageContext> = {}) => checkoutPage({
  checkout, clientSecret: "cs_test_fixture_secret_x", sessionId: "cs_test_fixture", publishableKey: "pk_test_fixture", storefrontUrl: "https://shop.example",
  context: { shopName: "Test shop", policies: [], images: new Map(), legacy: new Map(), ...context }, countries: ["CA"],
});
