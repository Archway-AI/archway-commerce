"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { dangerButton, primaryButton, secondaryButton, SectionCard } from "../../../../components/settings-screen.tsx";
import { settingsWrite } from "../../../../lib/settings-write.ts";
import type { StripeConnectSummary } from "../../../../lib/engine-types.ts";

type Start = { authorizeUrl: string; state: string; nonce: string; expiresAt: string };
const path = "/payments/stripe-connect/";
const restart = "Stripe could not confirm the connection. Check the account status and start again.";

export function callbackBody(raw: string | null, url: URL) {
  if (!raw) return;
  const { state, nonce, live, expiresAt } = JSON.parse(raw);
  const code = url.searchParams.get("code");
  if (!code || !state || state !== url.searchParams.get("state") || typeof live !== "boolean" ||
      typeof nonce !== "string" || !(Date.parse(expiresAt) > Date.now())) return;
  return { state, nonce, code, live, returnOrigin: url.origin };
}

export function StripeConnect({ summary, orgId }: { summary: StripeConnectSummary; orgId: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState("");
  const key = "stripe-connect/" + orgId;
  const standard = summary.authMode === "connect_standard";
  const active = standard && !summary.disconnected;
  const available = summary.live ? summary.liveEnabled : summary.testEnabled;

  useEffect(() => {
    const url = new URL(location.href);
    if (!url.searchParams.has("state") || !(url.searchParams.has("code") || url.searchParams.has("error"))) return;
    history.replaceState(history.state, "", url.pathname);
    async function complete() {
      setBusy(true);
      try {
        const raw = sessionStorage.getItem(key);
        sessionStorage.removeItem(key);
        const body = callbackBody(raw, url);
        if (!body) return setMessage(restart);
        const result = await settingsWrite(path + "complete", { body }, { current: null });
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
      const result = await settingsWrite<Start>(path + "start", { body: { live, returnOrigin: location.origin } }, { current: null });
      if (result.kind !== "ok") return setMessage(result.kind === "error" ? result.message : restart);
      const { authorizeUrl, state, nonce, expiresAt } = result.data;
      const url = new URL(authorizeUrl);
      if (url.origin !== "https://connect.stripe.com" || url.searchParams.get("state") !== state) return setMessage(restart);
      sessionStorage.setItem(key, JSON.stringify({ state, nonce, live, expiresAt }));
      location.assign(url.href);
    } catch { setMessage(restart); }
    finally { setBusy(false); }
  }

  async function verify() {
    setBusy(true);
    try {
      const result = await settingsWrite<{ accepting: boolean }>(path + "verify", { body: { live: summary.live } }, { current: null });
      setMessage(result.kind === "ok" ? result.data.accepting ? "Stripe payments enabled." : "Stripe charges remain disabled."
        : result.kind === "error" ? result.message : restart);
      router.refresh();
    } catch { setMessage("Could not verify Stripe status. Try again."); }
    finally { setBusy(false); }
  }

  async function disconnect() {
    setBusy(true);
    try {
      const result = await settingsWrite<{ warning: string }>(path + "disconnect", { body: { live: summary.live } }, { current: null });
      setMessage(result.kind === "ok" ? result.data.warning : result.kind === "error" ? result.message : restart);
      router.refresh();
    } finally {
      setConfirm(false);
      setBusy(false);
    }
  }

  if (!summary.enabled || summary.authMode === "byok") return null;
  return (
    <SectionCard title="Stripe Connect Standard">
      {summary.banner && <p role="alert" className="text-sm text-warning">{summary.banner}</p>}
      {message && <p role="status">{message}</p>}
      {active && <p>{summary.live ? "Live" : "Test"} account · Charges {summary.chargesEnabled ? "enabled" : "disabled"} · Payouts {summary.payoutsEnabled ? "enabled" : "disabled"}</p>}
      {active && <div className="space-y-2">
        <h3 className="font-medium">Automatic wallet registration</h3>
        {!summary.domains.length && <p>Verify a store domain to register Apple Pay and Google Pay.</p>}
        {summary.domains.map(d => <p key={d.host}>{d.host} · Apple Pay {d.applePay} · Google Pay {d.googlePay}</p>)}
      </div>}
      <div className="flex flex-wrap items-center gap-2">
        {!active && [false, true].map(live => (live ? summary.liveEnabled : summary.testEnabled) && (!standard || live === summary.live)
          ? <button key={String(live)} disabled={busy} className={primaryButton} onClick={() => start(live)}>
            {standard ? "Reconnect" : "Connect"} {live ? "live" : "test"} account
          </button> : null)}
        {active && available && summary.banner &&
          <button disabled={busy} className={primaryButton} onClick={verify}>Re-verify Stripe status</button>}
        {active && available && (confirm ? <>
          <p>Disconnecting stops new payments. Pending authorizations, refunds and disputes may require renewed access.</p>
          <button disabled={busy} className={dangerButton} onClick={disconnect}>Confirm disconnect</button>
          <button disabled={busy} className={secondaryButton} onClick={() => setConfirm(false)}>Cancel</button>
        </> : <button disabled={busy} className={secondaryButton} onClick={() => setConfirm(true)}>Disconnect Stripe</button>)}
      </div>
    </SectionCard>
  );
}
