import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { callbackBody, StripeConnect } from "../../src/app/(admin)/settings/payments/stripe-connect.tsx";
import type { StripeConnectSummary } from "../../src/lib/engine-types.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

function render(options: Partial<StripeConnectSummary>) {
  return renderToStaticMarkup(createElement(StripeConnect, { orgId: "shop", summary: {
    enabled: true, testEnabled: true, liveEnabled: false, authMode: null, live: false,
    disconnected: false, banner: null, domains: [], lastDisconnectedAt: null,
    chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: false, capabilitiesSyncedAt: null, ...options,
  } }));
}

it("keeps disabled and BYOK stores unchanged and only offers configured modes", () => {
  expect(render({ enabled: false })).toBe("");
  expect(render({ authMode: "byok" })).toBe("");
  expect(render({})).toContain("Connect test account");
  expect(render({})).not.toContain("live account");
});

it("shows the suspension, wallet readiness and disconnect or reconnect action", () => {
  const authMode = "connect_standard";
  const html = render({ authMode, banner: "Charges stopped", domains: [{ host: "shop.example", applePay: "active", googlePay: "pending" }] });
  for (const text of ['role="alert"', "Charges stopped", "Re-verify Stripe status", "Disconnect Stripe", "shop.example", "Apple Pay active", "Google Pay pending"]) expect(html).toContain(text);
  expect(render({ authMode, disconnected: true })).toContain("Reconnect test account");
  expect(render({ authMode, disconnected: true, banner: "Disconnected" })).not.toContain("Re-verify Stripe status");
  expect(render({ authMode })).not.toContain("Re-verify Stripe status");
});

it("requires the original, unexpired browser state before sending the code and nonce", () => {
  const url = new URL("https://admin.example/settings/payments?state=a&code=b");
  const saved = { state: "a", nonce: "n", live: false, expiresAt: new Date(Date.now() + 60000).toISOString() };
  expect(callbackBody(JSON.stringify(saved), url)).toEqual({ state: "a", nonce: "n", code: "b", live: false, returnOrigin: url.origin });
  expect(callbackBody(null, url)).toBeUndefined();
  expect(callbackBody(JSON.stringify({ ...saved, expiresAt: "2000-01-01" }), url)).toBeUndefined();
  expect(callbackBody(JSON.stringify({ ...saved, state: "wrong" }), url)).toBeUndefined();
});
