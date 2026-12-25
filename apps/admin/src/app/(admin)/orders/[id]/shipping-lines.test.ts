import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { OrderShippingLine } from "../../../../lib/engine-types.ts";
import { ShippingBreakdown, hasShipmentBreakdown } from "./shipping-lines.tsx";

const line = (over: Partial<OrderShippingLine>): OrderShippingLine => ({
  id: "l1", groupKey: "g1", title: "Ground", rateId: null, kind: "flat", priceMinor: "500", taxMinor: "0", currency: "USD", locationId: null, profileId: null, ...over,
});

describe("shipping breakdown on Order detail", () => {
  it("shows a breakdown only for more than one shipping line, and treats a missing list as none", () => {
    expect(hasShipmentBreakdown(undefined)).toBe(false);
    expect(hasShipmentBreakdown([])).toBe(false);
    expect(hasShipmentBreakdown([line({})])).toBe(false);
    expect(hasShipmentBreakdown([line({}), line({ id: "l2" })])).toBe(true);
  });

  it("lists each shipment's title and price in the order's currency", () => {
    const out = html(createElement("dl", null, createElement(ShippingBreakdown, { currency: "USD", lines: [line({ title: "Ground" }), line({ id: "l2", title: "Freight <b>", priceMinor: "1250" })] })));
    expect(out.match(/data-testid="shipping-line"/g)).toHaveLength(2);
    expect(out).toContain("Ground");
    expect(out).toContain("$5.00");
    expect(out).toContain("Freight &lt;b&gt;");
    expect(out).toContain("$12.50");
  });
});
