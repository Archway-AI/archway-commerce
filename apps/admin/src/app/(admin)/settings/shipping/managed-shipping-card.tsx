"use client";

// Settings > Shipping and delivery: Archway Shipping, the platform's pre-negotiated carrier rates. It holds no credentials: the shop's own ShipEngine and
// EasyPost keys stay on their own page, and turning this on or off never changes them.
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Row, SectionCard, dangerButton, primaryButton, secondaryButton } from "../../../../components/settings-screen.tsx";
import { StatusBadge } from "../../../../components/ui.tsx";
import type { ManagedShippingView } from "../../../../lib/settings-types.ts";
import { settingsWrite, type SettingsRetry } from "../../../../lib/settings-write.ts";

const MODE = { test: "Test", live: "Live" } as const;
const BILLING = {
  merchant_wallet: "Your own postage wallet. Each label is charged to it at the carrier's price, with no fee.",
  platform_consolidated: "Your platform pays for postage and bills you for it, with any agreed fee.",
} as const;

/** What the card says and offers for the engine's answer. */
export function managedShippingState({ available, mode, account, rates, tracking }: ManagedShippingView) {
  const active = account?.status === "active";
  const suspended = account?.status === "suspended";
  const enable = !available || suspended ? null
    : !active ? "Enable Archway Shipping"
    : account.mode !== mode ? `Switch to ${mode} mode`
    : !rates || !tracking ? "Use for rates and tracking"
    : null;
  return {
    label: active ? `Active in ${MODE[account.mode]} mode` : suspended ? "Suspended" : "Not enabled",
    tone: active ? "success" as const : suspended ? "warning" as const : "neutral" as const,
    billing: active || suspended ? BILLING[account.billingMode] : null,
    enable,
    disable: active,
  };
}

export function ManagedShippingCard({ view, isOwner }: { view: ManagedShippingView | null; isOwner: boolean }) {
  const router = useRouter();
  const retry = useRef<SettingsRetry["current"]>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const state = view && managedShippingState(view);

  async function run(action: "enable" | "disable") {
    setBusy(true);
    setMessage(null);
    try {
      const result = await settingsWrite(`/shipping/managed/${action}`, { body: {} }, retry);
      if (result.kind === "ok") setMessage({ text: action === "enable" ? "Archway Shipping is on." : "Archway Shipping is off.", error: false });
      else setMessage({ text: result.kind === "pending" ? "Awaiting approval." : result.message, error: result.kind !== "pending" });
      router.refresh();
    } finally {
      setConfirm(false);
      setBusy(false);
    }
  }

  return (
    <SectionCard
      id="archway-shipping"
      title="Archway Shipping (Pre-negotiated USPS, UPS, DHL)"
      description="Quote rates, buy labels and track parcels at pre-negotiated prices, with no carrier account of your own."
      actions={state && <StatusBadge label={state.label} tone={state.tone} />}
    >
      {!view && <p role="alert" className="text-sm text-warning">The Archway Shipping status could not be loaded. Reload the page to try again.</p>}
      {message && <p role={message.error ? "alert" : "status"} className={`text-sm ${message.error ? "text-danger" : "text-fg"}`}>{message.text}</p>}
      {view && state && (
        <>
          {state.billing && (
            <dl>
              <Row label="Billing mode">{state.billing}</Row>
              <Row label="Rates and labels">{view.rates ? "On" : "Off: another provider is set, or none"}</Row>
              <Row label="Tracking">{view.tracking ? "On" : "Off: another provider is set, or none"}</Row>
            </dl>
          )}
          {view.account?.status === "active" && view.account.mode === "test" && <p className="text-xs text-muted">Labels bought in test mode cannot be mailed.</p>}
          {view.account?.status === "active" && view.account.mode === "live" && view.account.billingMode === "merchant_wallet" && (
            <p className="text-xs text-muted">Live labels need money in your postage wallet. Ask your platform operator to add a payment method to it.</p>
          )}
          {view.account?.status === "suspended" && <p role="alert" className="text-sm text-warning">Your platform operator suspended this account, so no labels can be bought through it.</p>}
          {!view.available && !state.disable && view.account?.status !== "suspended" && <p className="text-sm text-muted">Archway Shipping is not available on this store&rsquo;s platform.</p>}
          {isOwner ? (
            <>
              {state.enable && (
                <p className="text-xs text-muted">
                  {state.disable ? "This" : "Enabling opens an EasyPost account for your store. It shares your store name, email and phone with EasyPost and accepts EasyPost’s terms of service. It"}
                  {" replaces your current rate and tracking providers. Your own ShipEngine and EasyPost credentials stay saved."}
                </p>
              )}
              {confirm && <p className="text-sm text-fg">Disabling turns off its live rates and tracking. No other provider is turned on in its place. Labels you bought stay, and you can still void them.</p>}
              <div className="flex flex-wrap items-center gap-2">
                {state.enable && !confirm && <button type="button" disabled={busy} data-archway-action="cm.shipping.managed_enable" className={primaryButton} onClick={() => void run("enable")}>{busy ? "Working…" : state.enable}</button>}
                {state.disable && (confirm ? (
                  <>
                    <button type="button" disabled={busy} data-archway-action="cm.shipping.managed_disable" className={dangerButton} onClick={() => void run("disable")}>Confirm disable</button>
                    <button type="button" disabled={busy} className={secondaryButton} onClick={() => setConfirm(false)}>Cancel</button>
                  </>
                ) : <button type="button" disabled={busy} className={secondaryButton} onClick={() => setConfirm(true)}>Disable</button>)}
              </div>
            </>
          ) : (state.enable || state.disable) && <p role="status" className="text-xs text-muted">Only a store owner can enable or disable Archway Shipping.</p>}
        </>
      )}
    </SectionCard>
  );
}
