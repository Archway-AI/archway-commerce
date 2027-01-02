import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ShippingRateView } from "../../../lib/engine-types.ts";
import { LocationActions } from "./locations/location-detail.tsx";
import { RateDialog } from "./shipping/shipping-dialogs.tsx";

// Render just the dialog contents on the server without mounting a portal or submitting a form.
vi.mock("../../../components/ui/dialog.tsx", () => {
  const contents = ({ children }: { children: ReactNode }) => children;
  return { Dialog: contents, DialogContent: contents, DialogHeader: contents, DialogTitle: contents, DialogFooter: contents };
});
vi.mock("../../../components/use-settings-write.ts", () => ({
  useSettingsWrite: () => ({ busy: false, notice: null, run: () => { throw new Error("No writes in display tests"); } }),
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({}) }));

describe("shipping estimates", () => {
  const props = { open: true, onOpenChange: vi.fn(), currency: "USD" };

  it("asks for a blank price and distinguishes a zero-price store pickup", () => {
    const blank = html(createElement(RateDialog, { ...props, zoneId: "zone" }));
    expect(blank).toContain("Enter a price to see the estimate.");
    expect(blank).not.toContain(">Free<");
    expect(blank).not.toContain("whole store");
    const pickup = html(createElement(RateDialog, { ...props, zoneId: null }));
    expect(pickup).toContain("This pickup option applies to the whole store.");
    expect(pickup).toContain(">Free<");
  });

  it("keeps a paid pickup estimate below the threshold and a free one at the threshold", () => {
    const rate: ShippingRateView = {
      id: "pickup", name: "Pickup", version: 1, active: true, kind: "pickup", zoneId: null, position: 0,
      amountMinor: "400", freeOverMinor: "8000", minWeightGrams: null, maxWeightGrams: null,
      minSubtotalMinor: null, maxSubtotalMinor: null,
    };
    const preview = (value: ShippingRateView) => html(createElement(RateDialog, { ...props, zoneId: null, rate: value }));
    // The initial sample order is $75.
    expect(preview(rate)).toContain(">$4.00<");
    expect(preview({ ...rate, freeOverMinor: "7500" })).toContain(">Free<");
  });
});

describe("stock transfer guidance", () => {
  const location = { id: "loc", name: "Store", active: true, isDefault: false, stock: { onHand: 3 } };

  it("distinguishes failed reads from a confirmed empty list", () => {
    const failed = html(createElement(LocationActions, { location, targets: [], targetsUnavailable: true }));
    const empty = html(createElement(LocationActions, { location, targets: [] }));
    expect(failed).toContain("Could not load transfer destinations.");
    expect(failed).not.toContain("Activate another location first.");
    expect(empty).toContain("Activate another location first.");
    expect(empty).not.toContain("Could not load transfer destinations.");
    for (const panel of [failed, empty]) {
      expect(panel).toContain(">Cancel<");
      expect(panel).toMatch(/<button\b(?=[^>]* data-archway-action="cm\.location\.deactivate")(?=[^>]* disabled="")/);
    }
  });

  it("leaves the destination choice visible with stock and omits transfer guidance without stock", () => {
    const ready = html(createElement(LocationActions, { location, targets: [{ id: "other", name: "Warehouse" }] }));
    expect(ready).toContain("Move its 3 units on hand to");
    expect(ready).not.toContain("Could not load transfer destinations.");
    const noStock = { ...location, stock: { onHand: 0 } };
    const unused = html(createElement(LocationActions, { location: noStock, targets: [], targetsUnavailable: true }));
    expect(unused).not.toContain("Could not load transfer destinations.");
  });
});
