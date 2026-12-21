import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ManagedShippingCard, managedShippingState } from "../../src/app/(admin)/settings/shipping/managed-shipping-card.tsx";
import type { ManagedShippingView } from "../../src/lib/settings-types.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const off: ManagedShippingView = { available: true, mode: "test", account: null, rates: false, tracking: false };
const account = { mode: "test", billingMode: "merchant_wallet", status: "active", createdAt: "2026-12-01T00:00:00.000Z", disconnectedAt: null } as const;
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

  it("offers no enable where the platform does not have it or suspended the shop, and still lets an active one be disabled", () => {
    expect(render({ ...off, available: false })).toContain("not available on this store");
    expect(render({ ...off, available: false })).not.toContain("<button");
    const suspended = render({ ...on, account: { ...account, status: "suspended" } });
    expect(suspended).toContain("Suspended");
    expect(suspended).not.toContain("<button");
    expect(render({ ...on, available: false })).toContain(">Disable<");
    expect(render(null)).toContain("could not be loaded");
  });

  it("offers the next step when the mode changed or another provider took over, and enabling again after a disable", () => {
    expect(managedShippingState({ ...on, mode: "live" }).enable).toBe("Switch to live mode");
    expect(managedShippingState({ ...on, rates: false }).enable).toBe("Use for rates and tracking");
    expect(managedShippingState({ ...on, account: { ...account, status: "disconnected", disconnectedAt: account.createdAt } })).toMatchObject({ label: "Not enabled", billing: null, enable: "Enable Archway Shipping", disable: false });
  });
});
