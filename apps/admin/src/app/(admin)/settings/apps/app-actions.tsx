"use client";

// The buttons that change an app: install (which shows the access token once), update access, uninstall, rotate the client secret.
// Each one calls the engine through the admin proxy, shows the outcome as a plain notice, then asks the page to read again.
import { useState } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import type { AppWriteResponse } from "../../../../lib/engine-types.ts";
import { appRequest, ClientSecretReveal, ConfirmDialog, NoticeBanner, ShownOnce, type Notice } from "./apps-ui.tsx";
import { BTN_DANGER } from "../../../../components/form-styles.ts";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";

const appPath = (appId: string, tail = "") => `/apps/${encodeURIComponent(appId)}${tail}`;

/** Installing a custom app makes its Admin API access token, and this is the one time it is shown. It stays here until the person leaves the page. */
export function InstallControls({ appId, installed, mode }: { appId: string; installed: boolean; mode: "overview" | "token" }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [wasInstalled, setWasInstalled] = useState(installed);
  // The token shows the moment the install answers, before the page reads again. An uninstalled app's token is dead, so it goes away then.
  if (wasInstalled !== installed) {
    setWasInstalled(installed);
    if (!installed && token) setToken(null);
  }

  async function install() {
    setBusy(true);
    setNotice(null);
    const res = await appRequest<AppWriteResponse>(appPath(appId, "/install"), { method: "POST", body: {} });
    setBusy(false);
    if (!res.ok) return setNotice(res.notice);
    if (res.data.accessToken) setToken(res.data.accessToken);
    setNotice({ kind: "ok", message: "App installed." });
    router.refresh();
  }

  return (
    <div className="space-y-3">
      <NoticeBanner notice={notice} />
      {token && (
        <ShownOnce
          label="Admin API access token"
          value={token}
          warning="Copy this token now. It will not be shown again. If you lose it, uninstall the app and install it again to get a new one."
        />
      )}
      {!installed && (
        <button type="button" className={BUTTON_PRIMARY} onClick={install} disabled={busy}>
          {busy ? "Installing…" : "Install app"}
        </button>
      )}
      {installed && !token && mode === "token" && (
        <div className="space-y-1">
          <code className="block rounded-[var(--radius-md)] border border-line-strong bg-bg px-3 py-2 font-mono text-xs text-dim">cmat_••••••••••••••••••••••••••••••••</code>
          <p className="text-xs text-muted">The access token was shown once, when the app was installed. To get a new one, uninstall the app and install it again.</p>
        </div>
      )}
    </div>
  );
}

/** A custom app changed what it asks for. The owner applies it by installing again (no new token is made). */
export function UpdateAccessButton({ appId, scopes }: { appId: string; scopes: string[] }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  async function update() {
    setBusy(true);
    setNotice(null);
    const res = await appRequest<AppWriteResponse>(appPath(appId, "/install"), { method: "POST", body: { scopes } });
    setBusy(false);
    if (!res.ok) return setNotice(res.notice);
    setNotice({ kind: "ok", message: "Access updated." });
    router.refresh();
  }

  return (
    <div className="space-y-2">
      <NoticeBanner notice={notice} />
      <button type="button" className={BUTTON_PRIMARY} onClick={update} disabled={busy}>
        {busy ? "Updating…" : "Update access"}
      </button>
    </div>
  );
}

export function UninstallButton({ appId, title, compact = false }: { appId: string; title: string; compact?: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  async function uninstall() {
    setBusy(true);
    const res = await appRequest<AppWriteResponse>(appPath(appId, "/uninstall"), { method: "POST", body: {} });
    setBusy(false);
    setOpen(false);
    if (!res.ok) return setNotice(res.notice);
    setNotice({ kind: "ok", message: `${title} was uninstalled.` });
    router.refresh();
  }

  return (
    <div className="space-y-2">
      <button type="button" className={BTN_DANGER} onClick={() => setOpen(true)} aria-label={compact ? `Uninstall ${title}` : undefined}>
        Uninstall{compact ? "" : " app"}
      </button>
      {notice && <NoticeBanner notice={notice} />}
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={`Uninstall ${title}?`}
        description="The app loses its access to this store. Its access tokens stop working and its webhooks are removed. You can install it again later."
        confirmLabel="Uninstall"
        destructive
        busy={busy}
        onConfirm={uninstall}
      />
    </div>
  );
}

/** The client secret: hidden until an owner asks, rotated on request. A rotated secret is shown once more here and can be read again later. */
export function ClientSecretControls({ appId, version }: { appId: string; version: number }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);

  async function rotate() {
    setBusy(true);
    setNotice(null);
    const res = await appRequest<AppWriteResponse>(appPath(appId, "/rotate-secret"), { method: "POST", body: { expectedVersion: version } });
    setBusy(false);
    setOpen(false);
    if (!res.ok) return setNotice(res.notice);
    setFresh(res.data.clientSecret ?? null);
    router.refresh();
  }

  return (
    <div className="space-y-3">
      <NoticeBanner notice={notice} />
      {fresh ? (
        <ShownOnce label="New client secret" value={fresh} warning="The client secret was changed. Copy the new one now and update the app. The old secret no longer works." />
      ) : (
        <ClientSecretReveal appId={appId} refreshKey={version} />
      )}
      <div>
        <button type="button" className={BUTTON_SECONDARY} onClick={() => setOpen(true)}>
          <RefreshCw className="size-3.5" aria-hidden />
          Rotate client secret
        </button>
      </div>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Rotate the client secret?"
        description="The current secret stops working at once. The app, and anything that checks its webhook signatures, must use the new secret."
        confirmLabel="Rotate secret"
        destructive
        busy={busy}
        onConfirm={rotate}
      />
    </div>
  );
}
