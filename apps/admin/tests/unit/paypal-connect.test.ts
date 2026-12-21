import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { paypalCallback, PayPalConnect } from "../../src/app/(admin)/settings/payments/paypal-connect.tsx";
import type { PayPalConnectSummary } from "../../src/lib/settings-types.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

function render(options: Partial<PayPalConnectSummary>) {
  return renderToStaticMarkup(createElement(PayPalConnect, { orgId: "shop", summary: {
    testEnabled: true, liveEnabled: false, authMode: null, live: false, usable: false,
    disconnected: false, banner: null, lastDisconnectedAt: null,
    chargesEnabled: false, detailsSubmitted: false, capabilitiesSyncedAt: null, ...options,
  } }));
}

it("offers configured partner modes or the merchant's own credentials", () => {
  expect(render({})).toContain("Connect PayPal (sandbox)");
  expect(render({})).not.toContain("Connect PayPal (live)");
  expect(render({ testEnabled: false })).toContain("Use your own PayPal credentials");
  expect(render({ authMode: "byok" })).not.toContain("Connect PayPal");
});

it("exposes seller status, verification and disconnection controls for the active connection", () => {
  const authMode = "oauth_partner";
  const html = render({ authMode, banner: "Suspended" });
  for (const text of ['role="alert"', "Suspended", "Verify PayPal status", "Disconnect PayPal"]) expect(html).toContain(text);
  expect(render({ authMode, disconnected: true })).toContain("Reconnect PayPal");
  expect(render({ authMode, disconnected: true })).not.toContain("Verify PayPal status");
});

it("sends only the seller ID with the original unexpired browser state and nonce", () => {
  const url = new URL("https://admin.example/settings/payments?state=a&merchantId=tracking&merchantIdInPayPal=seller&permissionsGranted=true");
  const saved = { state: "a", nonce: "n", live: false, expiresAt: new Date(Date.now() + 60000).toISOString() };
  expect(paypalCallback(JSON.stringify(saved), url)).toEqual({ state: "a", nonce: "n", merchantId: "seller", live: false, returnOrigin: url.origin });
  expect(paypalCallback(null, url)).toBeUndefined();
  expect(paypalCallback(JSON.stringify({ ...saved, expiresAt: "2000-01-01" }), url)).toBeUndefined();
  expect(paypalCallback(JSON.stringify({ ...saved, state: "wrong" }), url)).toBeUndefined();
});
