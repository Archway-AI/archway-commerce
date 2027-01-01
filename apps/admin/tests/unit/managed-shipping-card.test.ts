import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ManagedShippingCard, managedShippingState, walletFormError } from "../../src/app/(admin)/settings/shipping/managed-shipping-card.tsx";
import type { ManagedShippingView } from "../../src/lib/settings-types.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const off: ManagedShippingView = { available: true, mode: "test", account: null, rates: false, tracking: false };
const account = { mode: "test", billingMode: "merchant_wallet", status: "active", createdAt: "2026-12-01T00:00:00.000Z", disconnectedAt: null, walletFundedAt: null, walletMethodPriority: null } as const;
const on: ManagedShippingView = { ...off, account, rates: true, tracking: true };
const render = (view: ManagedShippingView | null, isOwner = true) => renderToStaticMarkup(createElement(ManagedShippingCard, { view, isOwner }));

describe("Archway Shipping card", () => {
  it("offers one button to an owner, and says what enabling shares, accepts and replaces", () => {
    const html = render(off);
    for (const text of ["Archway Shipping (Pre-negotiated USPS, UPS, DHL)", "Not enabled", "Enable Archway Shipping", 'data-archway-action="cm.shipping.managed_enable"',
      "store name, email and phone", "terms of service", "credentials stay saved"]) expect(html).toContain(text);
    expect(html).not.toContain("Billing mode");
    expect(html).not.toContain("<input");
  });

  it("shows the mode and who pays for postage while it is active, and lets an owner disable it", () => {
    const test = render(on);
    for (const text of ["Active in Test mode", "Billing mode", "Your own postage wallet", "cannot be mailed", ">Disable<"]) expect(test).toContain(text);
    expect(test).not.toContain("cm.shipping.managed_enable");
    const live = render({ ...on, mode: "live", account: { ...account, mode: "live" } });
    expect(live).toContain("Active in Live mode");
    expect(live).toContain("Live labels need money in your postage wallet");
    expect(render({ ...on, account: { ...account, billingMode: "platform_consolidated" } })).toContain("Your platform pays for postage");
  });

  it("gives staff the status and no button", () => {
    for (const view of [off, on]) {
      const html = render(view, false);
      expect(html).toContain("Only a store owner can enable or disable");
      expect(html).not.toContain("<button");
    }
  });

  it("offers no enable when managed shipping is disabled or suspended, and still lets an active one be disabled", () => {
    const unavailable = render({ ...off, available: false });
    expect(unavailable).toContain("not enabled for this deployment");
    expect(unavailable).toContain("ARCHWAY_SHIPPING_ENABLED=1");
    expect(unavailable).not.toContain("<button");
    const suspended = render({ ...on, account: { ...account, status: "suspended" } });
    expect(suspended).toContain("Suspended");
    expect(suspended).not.toContain("platform operator");
    expect(suspended).not.toContain("<button");
    expect(render({ ...on, available: false })).toContain(">Disable<");
    expect(render(null)).toContain("could not be loaded");
  });

  it("offers the next step when the mode changed or another provider took over, and enabling again after a disable", () => {
    expect(managedShippingState({ ...on, mode: "live" }).enable).toBe("Switch to live mode");
    expect(managedShippingState({ ...on, rates: false }).enable).toBe("Use for rates and tracking");
    expect(managedShippingState({ ...on, account: { ...account, status: "disconnected", disconnectedAt: account.createdAt } })).toMatchObject({ label: "Not enabled", billing: null, enable: "Enable Archway Shipping", disable: false });
  });

  it("has a Funding wallet section: status, and a form of three fields for an owner that takes a Stripe reference and never a card number", () => {
    const html = render(on);
    for (const text of ["Funding wallet", "No payment method attached yet", 'aria-label="Attach a payment method"', "Stripe customer id", "Payment method reference", "Primary", "Secondary",
      'data-archway-action="cm.shipping.managed_wallet_add"', "Never enter a card number"]) expect(html).toContain(text);
    expect(html).not.toContain('type="password"');
    expect(render({ ...on, mode: "live", account: { ...account, mode: "live" } })).toContain("Add a payment method to it below");
    const funded = render({ ...on, account: { ...account, walletFundedAt: "2026-12-10T12:00:00.000Z", walletMethodPriority: "secondary" } });
    expect(funded).toContain("Funded");
    expect(funded).toContain("secondary method");
    expect(funded).not.toContain("No payment method attached yet");
  });

  it("shows staff the wallet status and no form, and offers none while suspended or to a platform-billed account", () => {
    const staff = render(on, false);
    expect(staff).toContain("Funding wallet");
    expect(staff).toContain("Only a store owner can add a payment method");
    expect(staff).not.toContain("<form");
    expect(render({ ...on, account: { ...account, status: "suspended" } })).not.toContain("<form");
    expect(render({ ...on, account: { ...account, billingMode: "platform_consolidated" } })).not.toContain("Funding wallet");
    expect(render(off)).not.toContain("Funding wallet");
  });

  it("checks the wallet fields before they leave the browser", () => {
    const ok = { customer: "cus_Qx9RkLm2Zt7Pa", method: "pm_1NxAbCdEfGhIjKlMnOpQrStU" };
    expect(walletFormError(ok)).toBeNull();
    expect(walletFormError({ ...ok, method: "card_1AbCd" })).toBeNull();
    expect(walletFormError({ ...ok, method: "ba_1AbCd" })).toBeNull();
    for (const card of ["4242424242424242", "4242 4242 4242 4242", "4242-4242-4242-4242"]) expect(walletFormError({ ...ok, method: card })).toMatch(/card number/);
    expect(walletFormError({ ...ok, customer: "4242424242424242" })).toMatch(/cus_/);
    expect(walletFormError({ ...ok, customer: "pm_123" })).toMatch(/cus_/);
    expect(walletFormError({ ...ok, method: "tok_visa" })).toMatch(/pm_/);
    expect(walletFormError({ ...ok, method: "" })).toMatch(/pm_/);
  });
});
