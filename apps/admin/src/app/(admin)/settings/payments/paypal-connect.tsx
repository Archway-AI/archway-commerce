"use client";

import Link from "next/link";
import { DisconnectDialog } from "./disconnect-dialog.tsx";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Pill, secondaryButton } from "../../../../components/settings-screen.tsx";
import { settingsWrite, type SettingsRetry } from "../../../../lib/settings-write.ts";
import type { PayPalConnectSummary } from "../../../../lib/settings-types.ts";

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

export function PayPalConnect({ summary, orgId }: { summary: PayPalConnectSummary | undefined; orgId: string }) {
  const router = useRouter();
  const retry = useRef<SettingsRetry["current"]>(null);
  const [busy, setBusy] = useState(false);
  const [choices, setChoices] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState("");
  const key = "paypal-connect/" + orgId;
  const active = summary?.authMode === "oauth_partner" && !summary.disconnected;
  const available = summary?.live ? summary.liveEnabled : summary?.testEnabled;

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
      else setMessage(action === "disconnect" ? "PayPal disconnected." : result.data.accepting == null ? "Payment status not known." : result.data.accepting ? "PayPal payments enabled." : "PayPal payments suspended.");
      router.refresh();
    } finally {
      setConfirm(false);
      setBusy(false);
    }
  }

  return (
    <section className="-mx-4 flex flex-col gap-2 border-t border-line px-4 pt-3 text-sm">
      <div className="flex flex-wrap items-center gap-3">
        <div className="mr-auto min-w-28 flex-1"><p className="font-medium">PayPal</p><p className="text-[13px] text-muted">PayPal balance and cards</p></div>
        {summary && !active && summary.authMode !== "byok" && <>
          <Pill>Not connected</Pill>
          <button type="button" className={secondaryButton} aria-expanded={choices} onClick={() => setChoices(!choices)}>{summary.disconnected ? "Reconnect" : "Connect"}</button>
        </>}
      </div>
      {!summary && <p role="alert">Account status not known.</p>}
      {summary?.banner && <p role="alert" className="text-sm text-warning">{summary.banner}</p>}
      {message && <p role="status">{message}</p>}
      {active && <p>{summary.live ? "Live" : "Sandbox"} account · {summary.usable ? "Accepting payments" : "Payments suspended"}</p>}
      {active && summary.capabilitiesSyncedAt && <p className="text-xs text-muted">Last verified {new Date(summary.capabilitiesSyncedAt).toUTCString()}</p>}
      <div hidden={!!summary && !active && summary.authMode !== "byok" && !choices}>
        <div className="flex flex-wrap items-center gap-2">
          {summary && !active && summary.authMode !== "byok" && <>
            {summary.testEnabled && <button disabled={busy} className={secondaryButton} onClick={() => start(false)}>
              {summary.disconnected ? "Reconnect PayPal" : "Connect PayPal"} (sandbox)
            </button>}
            {summary.liveEnabled && <button disabled={busy} className={secondaryButton} onClick={() => start(true)}>
              {summary.disconnected ? "Reconnect PayPal" : "Connect PayPal"} (live)
            </button>}
          </>}
          {active && available && <button disabled={busy} className={secondaryButton} onClick={() => update("verify")}>Verify PayPal status</button>}
          {active && available && <>
            <button disabled={busy} className={secondaryButton} onClick={() => setConfirm(true)}>Disconnect PayPal</button>
            <DisconnectDialog provider="PayPal" live={summary.live} open={confirm} onOpenChange={setConfirm} busy={busy} onConfirm={() => void update("disconnect")} />
          </>}
          {!active && <Link className={secondaryButton} href="/settings/archway/payment-provider">Use your own PayPal credentials</Link>}
        </div>
      </div>
    </section>
  );
}
