"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { dangerButton, primaryButton, secondaryButton, SectionCard } from "../../../../components/settings-screen.tsx";
import type { TaxModeResponse } from "../../../../lib/engine-types.ts";
import { settingsWrite, type SettingsRetry } from "../../../../lib/settings-write.ts";
import type { PayPalConnectSummary } from "../../../../lib/settings-types.ts";
import { validatePaymentConfiguration } from "./capabilities.ts";
import { CompatibilityIssueList } from "./capabilities.tsx";

type Start = { authorizeUrl: string; state: string; nonce: string; expiresAt: string };
const path = "/payments/paypal-connect/";
const restart = "PayPal could not confirm the connection. Check your account status and start again.";

export function paypalCallback(raw: string | null, url: URL) {
  if (!raw) return;
  const { state, nonce, live, expiresAt } = JSON.parse(raw);
  const merchantId = url.searchParams.get("merchantIdInPayPal");
  if (!merchantId || !state || state !== url.searchParams.get("state") || typeof live !== "boolean" ||
    typeof nonce !== "string" || !nonce || !(Date.parse(expiresAt) > Date.now())) return;
  return { state, nonce, merchantId, live, returnOrigin: url.origin };
}

export function PayPalConnect({
  summary,
  orgId,
  taxMode = null,
}: {
  summary: PayPalConnectSummary | undefined;
  orgId: string;
  taxMode?: TaxModeResponse["taxMode"] | null;
}) {
  const router = useRouter();
  const retry = useRef<SettingsRetry["current"]>(null);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState("");
  const key = "paypal-connect/" + orgId;
  const active = summary?.authMode === "oauth_partner" && !summary.disconnected;
  const available = summary?.live ? summary.liveEnabled : summary?.testEnabled;
  const connectValidation = validatePaymentConfiguration({ enabledProviders: ["paypal"], taxMode });
  const blockingConnectIssues = connectValidation.issues.filter((i) => i.severity === "block");
  const blockedByTax = !active && connectValidation.hasBlockingConflicts;

  useEffect(() => {
    const url = new URL(location.href);
    if (!url.searchParams.has("merchantIdInPayPal") || !url.searchParams.has("state")) return;
    history.replaceState(history.state, "", url.pathname);
    async function complete() {
      setBusy(true);
      try {
        const raw = sessionStorage.getItem(key);
        sessionStorage.removeItem(key);
        const body = paypalCallback(raw, url);
        if (!body) return setMessage(restart);
        const result = await settingsWrite(path + "complete", { body }, retry);
        if (result.kind === "ok") router.refresh();
        else setMessage(result.kind === "error" ? result.message : restart);
      } catch { setMessage(restart); }
      finally { setBusy(false); }
    }
    void complete();
  }, [key, router]);

  async function start(live: boolean) {
    if (blockedByTax) {
      setMessage(blockingConnectIssues[0]?.message ?? "Turn off automatic Stripe Tax before connecting PayPal.");
      return;
    }
    setBusy(true);
    try {
      const result = await settingsWrite<Start>(path + "start", { body: { live, returnOrigin: location.origin } }, retry);
      if (result.kind !== "ok") return setMessage(result.kind === "error" ? result.message : restart);
      const { authorizeUrl, state, nonce, expiresAt } = result.data;
      const url = new URL(authorizeUrl);
      if (url.username || url.password || url.origin !== (live ? "https://www.paypal.com" : "https://www.sandbox.paypal.com")) {
        return setMessage(restart);
      }
      sessionStorage.setItem(key, JSON.stringify({ state, nonce, live, expiresAt }));
      location.assign(url.href);
    } catch { setMessage(restart); }
    finally { setBusy(false); }
  }

  async function update(action: "verify" | "disconnect") {
    if (!summary) return;
    setBusy(true);
    try {
      const result = await settingsWrite<{ accepting?: boolean }>(path + action, { body: { live: summary.live } }, retry);
      if (result.kind !== "ok") setMessage(result.kind === "pending" ? "Awaiting approval." : result.message);
      else setMessage(action === "disconnect" ? "PayPal disconnected." : result.data.accepting ? "PayPal payments enabled." : "PayPal payments suspended.");
      router.refresh();
    } finally {
      setConfirm(false);
      setBusy(false);
    }
  }

  return (
    <SectionCard title="Direct PayPal" description="Offer PayPal, Venmo and Pay in 4 to eligible buyers.">
      {summary?.banner && <p role="alert" className="text-sm text-warning">{summary.banner}</p>}
      {blockedByTax && (
        <div className="space-y-1.5" data-testid="paypal-compatibility-alert">
          <CompatibilityIssueList issues={blockingConnectIssues} testId="paypal-connect-conflicts" />
          <Link href="/settings/taxes" className="inline-block text-xs font-medium text-fg underline underline-offset-4">
            Manage automatic tax settings
          </Link>
        </div>
      )}
      {message && <p role="status">{message}</p>}
      {active && <p>{summary.live ? "Live" : "Sandbox"} account · {summary.usable ? "Accepting payments" : "Payments suspended"}</p>}
      {active && summary.capabilitiesSyncedAt && <p className="text-xs text-muted">Last verified {new Date(summary.capabilitiesSyncedAt).toUTCString()}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {summary && !active && summary.authMode !== "byok" && <>
          {summary.testEnabled && <button disabled={busy || blockedByTax} className={primaryButton} onClick={() => start(false)}>
            {summary.disconnected ? "Reconnect PayPal" : "Connect PayPal"} (sandbox)
          </button>}
          {summary.liveEnabled && <button disabled={busy || blockedByTax} className={primaryButton} onClick={() => start(true)}>
            {summary.disconnected ? "Reconnect PayPal" : "Connect PayPal"} (live)
          </button>}
        </>}
        {active && available && <button disabled={busy} className={secondaryButton} onClick={() => update("verify")}>Verify PayPal status</button>}
        {active && available && (confirm ? <>
          <p>Disconnecting stops new payments. Existing orders stay linked to this account for refunds and disputes.</p>
          <button disabled={busy} className={dangerButton} onClick={() => update("disconnect")}>Confirm disconnect</button>
          <button disabled={busy} className={secondaryButton} onClick={() => setConfirm(false)}>Cancel</button>
        </> : <button disabled={busy} className={secondaryButton} onClick={() => setConfirm(true)}>Disconnect PayPal</button>)}
        {!active && <Link className={secondaryButton} href="/settings/archway/payment-provider">Use your own PayPal credentials</Link>}
      </div>
    </SectionCard>
  );
}
