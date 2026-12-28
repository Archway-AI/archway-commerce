"use client";

import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";

// Settings > Shipping and delivery: Archway Shipping, the platform's pre-negotiated carrier rates. It holds no credentials: the shop's own ShipEngine and
// EasyPost keys stay on their own page, and turning this on or off never changes them.
import { SettingsSelect } from "../../../../components/settings-select.tsx";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Field, Row, SectionCard, dangerButton, inputClass, primaryButton, secondaryButton } from "../../../../components/settings-screen.tsx";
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

/** The three fields the wallet route takes, checked before the request leaves the browser (the engine checks them again). Null when they are fine. */
export function walletFormError({ customer, method }: { customer: string; method: string }): string | null {
  const digits = (value: string) => value.replace(/\D/g, "");
  if (/^[\d\s.-]+$/.test(method) && digits(method).length >= 12) return "That looks like a card number. Paste the Stripe payment method reference (pm_...), never a card number.";
  if (!/^cus_[A-Za-z0-9]{1,200}$/.test(customer.trim())) return "Enter the Stripe customer id, which starts with cus_.";
  if (!/^(?:pm|card|ba)_[A-Za-z0-9]{1,200}$/.test(method.trim())) return "Enter the Stripe payment method reference, which starts with pm_, card_ or ba_.";
  return null;
}

/** Funding wallet: attach a card or bank account the merchant already tokenized with Stripe to the account's EasyPost wallet. Nothing typed here is kept. */
function WalletSection({ account, canEdit }: { account: NonNullable<ManagedShippingView["account"]>; canEdit: boolean }) {
  const router = useRouter();
  const retry = useRef<SettingsRetry["current"]>(null);
  const [customer, setCustomer] = useState("");
  const [method, setMethod] = useState("");
  const [priority, setPriority] = useState<"primary" | "secondary">("primary");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [review, setReview] = useState(false);
  const funded = account.walletFundedAt;

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const problem = walletFormError({ customer, method });
    if (problem) return setMessage({ text: problem, error: true });
    setReview(true);
  }

  async function attach() {
    if (busy || !review) return;
    setReview(false);
    setBusy(true);
    setMessage(null);
    try {
      const result = await settingsWrite("/shipping/managed/wallet", { body: { stripeCustomerId: customer.trim(), paymentMethodReference: method.trim(), priority } }, retry);
      if (result.kind === "ok") {
        // Cleared at once: the references are not shown again and not kept.
        setCustomer("");
        setMethod("");
        setMessage({ text: "Payment method added to your postage wallet.", error: false });
        router.refresh();
      } else setMessage({ text: result.kind === "pending" ? "Awaiting approval." : result.message, error: result.kind !== "pending" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Funding wallet" className="mt-4 border-t border-line pt-4">
      <h3 className="text-sm font-semibold text-fg">Funding wallet</h3>
      <p className="mt-1 text-xs text-muted">
        Postage is paid from your own EasyPost wallet. Attach a card or bank account you already saved with Stripe, using its Stripe customer id and payment method reference. Never enter a card number.
      </p>
      <dl>
        <Row label="Wallet">
          {funded ? <>Funded {new Date(funded).toLocaleDateString("en-US", { dateStyle: "medium" })}{account.walletMethodPriority ? ` (${account.walletMethodPriority} method)` : ""}</> : "No payment method attached yet"}
        </Row>
      </dl>
      {message && <p role={message.error ? "alert" : "status"} className={`mt-2 text-sm ${message.error ? "text-danger" : "text-fg"}`}>{message.text}</p>}
      {canEdit && account.status === "active" && (
        <form onSubmit={(e) => void submit(e)} className="mt-3 grid gap-3 sm:grid-cols-2" aria-label="Attach a payment method">
          <Field label="Stripe customer id" htmlFor="wallet-customer" hint="Starts with cus_">
            <input id="wallet-customer" className={inputClass} value={customer} onChange={(e) => setCustomer(e.target.value)} autoComplete="off" spellCheck={false} placeholder="cus_..." disabled={busy} />
          </Field>
          <Field label="Payment method reference" htmlFor="wallet-method" hint="Starts with pm_, card_ or ba_">
            <input id="wallet-method" className={inputClass} value={method} onChange={(e) => setMethod(e.target.value)} autoComplete="off" spellCheck={false} placeholder="pm_..." disabled={busy} />
          </Field>
          <Field label="Priority" htmlFor="wallet-priority" hint="Choose Secondary to add a backup payment method.">
            <SettingsSelect id="wallet-priority" value={priority} onValueChange={(selected) => setPriority(selected === "secondary" ? "secondary" : "primary")} disabled={busy}>
              <option value="primary">Primary</option>
              <option value="secondary">Secondary (backup)</option>
            </SettingsSelect>
          </Field>
          <div className="flex items-end">
            <button type="submit" disabled={busy || !customer || !method} data-archway-action="cm.shipping.managed_wallet_add" className={primaryButton}>{busy ? "Adding…" : "Add payment method"}</button>
          </div>
        </form>
      )}
      {canEdit && <ConfirmDialog open={review} onOpenChange={setReview}
        title="Add payment method to postage wallet?"
        description={`${MODE[account.mode]} mode · ${priority === "primary" ? "Primary" : "Secondary"} payment method. ${BILLING[account.billingMode]}`}
        confirmLabel="Add payment method" danger={account.mode === "live"} busy={busy} onConfirm={() => void attach()} />}
      {!canEdit && <p role="status" className="mt-2 text-xs text-muted">Only a store owner can add a payment method.</p>}
    </section>
  );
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
      actions={state && <StatusBadge capitalize={false} label={state.label} tone={state.tone} />}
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
          {view.account?.status === "active" && view.account.mode === "live" && view.account.billingMode === "merchant_wallet" && !view.account.walletFundedAt && (
            <p className="text-xs text-muted">Live labels need money in your postage wallet. Add a payment method to it below.</p>
          )}
          {view.account?.status === "suspended" && <p role="alert" className="text-sm text-warning">Your platform operator suspended this account, so no labels can be bought through it.</p>}
          {!view.available && !state.disable && view.account?.status !== "suspended" && <p className="text-xs text-muted">Archway Shipping is not available on this store&rsquo;s platform.</p>}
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
          {view.account && view.account.status !== "disconnected" && view.account.billingMode === "merchant_wallet" && <WalletSection account={view.account} canEdit={isOwner} />}
        </>
      )}
    </SectionCard>
  );
}
