import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CaptureSettings } from "./capture-settings.tsx";
import { AuthorizationPanel } from "../../orders/[id]/authorization-panel.tsx";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

it("shows the saved capture method before opening the panel", () => {
  const html = renderToStaticMarkup(createElement(CaptureSettings, { capture: {
    method: "manual_on_fulfill", options: ["automatic", "manual", "manual_on_fulfill"], detail: "Capture on shipment",
  } }));
  expect(html).toContain("Payment capture");
  expect(html).toContain("Automatically at first fulfillment");
  for (const [method, label] of [["manual", "Manually"], ["automatic", "Automatically at checkout"]] as const) {
    expect(renderToStaticMarkup(createElement(CaptureSettings, { capture: {
      method, options: ["automatic", "manual", "manual_on_fulfill"], detail: "",
    } }))).toContain(label);
  }
});

it("shows the authorized amount, UTC deadline and actions only on writable orders", () => {
  const render = (readOnly: boolean, held = false) => renderToStaticMarkup(createElement(AuthorizationPanel, {
    orderId: "order-1", amount: "$12.34", expiresAt: "2026-12-25T12:00:00.000Z", onFulfill: true, held, readOnly,
  }));
  const html = render(false);
  expect(html).toContain("$12.34");
  expect(html).toContain("25 Dec 2026 12:00:00 GMT");
  expect(html).toContain("Capture payment");
  expect(html).toContain("Void authorization");
  expect(render(false, true)).toMatch(/<button[^>]+disabled[^>]*>Capture payment/);
  expect(render(true)).not.toContain("Capture payment");
  expect(render(true)).not.toContain("Void authorization");
});
