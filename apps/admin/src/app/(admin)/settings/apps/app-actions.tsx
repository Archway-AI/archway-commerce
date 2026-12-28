"use client";

// The buttons that change an app: install (which shows the access token once), update access, uninstall, rotate the client secret.
// Each one calls the engine through the admin proxy, shows the outcome as a plain notice, then asks the page to read again.
import { useState } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { SidePanel, Checkbox } from "@archwayai/ui/ui";
import { reviewPermissions } from "./review-permissions.ts";
import type { AppWriteResponse, AppView } from "../../../../lib/engine-types.ts";
import { appRequest, ClientSecretReveal, ConfirmDialog, NoticeBanner, ShownOnce, type Notice } from "./apps-ui.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";

const appPath = (appId: string, tail = "") => `/apps/${encodeURIComponent(appId)}${tail}`;

type ReviewApp = Pick<AppView, "id" | "title" | "version" | "requestedScopes" | "redirectUrls" | "source" | "installation">;

function AccessReview({ app, upgrade = false, busy, submit }: {
  app: ReviewApp;
  upgrade?: boolean;
  busy: boolean;
  submit: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [approved, approve] = useState(false);
  const permissions = reviewPermissions(app.requestedScopes, upgrade ? app.installation?.grantedScopes : undefined);
  function close() {
    if (busy) return;
    setOpen(false);
    approve(false);
  }
  return (
    <>
      <button type="button" className={BUTTON_PRIMARY} onClick={() => setOpen(true)} disabled={busy}>
        {upgrade ? "Approve new access" : "Install app"}
      </button>
      {open && (
        <SidePanel title={upgrade ? "Review app upgrade" : "Review app install"} recordKey={app.id} onClose={close}
          footer={<div className="flex w-full justify-end gap-2">
            <button type="button" className={BUTTON_SECONDARY} disabled={busy} onClick={close}>Cancel</button>
            <button type="button" className={`${BUTTON_PRIMARY} font-medium!`} disabled={busy || (upgrade && !approved)}
              onClick={async () => { await submit(); close(); }}>
              {busy ? "Working…" : upgrade ? "Upgrade app" : "Install app"}
            </button>
          </div>}>
          <div className="space-y-4 text-sm">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-3 px-4 py-3 text-[13px] text-muted [&_dd]:text-right [&_dd]:text-fg [&_dd]:[overflow-wrap:anywhere]">
              {upgrade ? <>
                <dt>Current version</dt><dd>{app.source?.version || "Not known"}</dd>
                <dt>New version</dt><dd>Not known</dd>
              </> : <>
                <dt>App</dt><dd>{app.title}</dd>
                <dt>Version</dt><dd>{app.source?.version || "Not known"}</dd>
                <dt>Repository</dt><dd>{app.source?.repo || "Not known"}</dd>
              </>}
            </dl>
            <p className="text-sm text-muted">{upgrade ? "This replaces the access the app has now. It does not update extensions." : "Installing gives this app access to this store and creates an Admin API access token."}</p>
            {!permissions.length && <p>{upgrade ? "No changes to access." : "No access requested."}</p>}
            <dl className="space-y-3 px-4 py-3 text-[13px]">
              {permissions.map(([area, level]) => (
                <div key={area} className="flex justify-between gap-3">
                  <dt className="break-words text-muted">{area}</dt><dd className="shrink-0">{level}</dd>
                </div>
              ))}
            </dl>
            {upgrade && <label className="flex items-start gap-2">
              <Checkbox checked={approved} disabled={busy} onCheckedChange={v => approve(v === true)} />
              Approve the requested access
            </label>}
            <div className="space-y-2">
              <h3 className="font-medium">For developers</h3>
              <p className="text-[13px] font-medium">Allowed destination</p>
              {app.redirectUrls.length ? app.redirectUrls.map(url => (
                <p key={url} className="break-all rounded border border-line-strong px-3 py-1.5">{url}</p>
              )) : <p className="text-muted">No return address set.</p>}
              <p className="break-words text-xs text-muted">{app.requestedScopes.join(", ")}</p>
            </div>
          </div>
        </SidePanel>
      )}
    </>
  );
}

/** Installing a custom app makes its Admin API access token, and this is the one time it is shown. It stays here until the person leaves the page. */
export function InstallControls({ app, installed, mode }: { app: ReviewApp; installed: boolean; mode: "overview" | "token" }) {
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
    const res = await appRequest<AppWriteResponse>(appPath(app.id, "/install"), { method: "POST", body: {} });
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
        <AccessReview key={app.version} app={app} busy={busy} submit={install} />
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
export function UpdateAccessButton({ app }: { app: ReviewApp }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  async function update() {
    setBusy(true);
    setNotice(null);
    const res = await appRequest<AppWriteResponse>(appPath(app.id, "/install"), { method: "POST", body: { scopes: app.requestedScopes } });
    setBusy(false);
    if (!res.ok) return setNotice(res.notice);
    setNotice({ kind: "ok", message: "Access updated." });
    router.refresh();
  }

  return (
    <div className="space-y-2">
      <NoticeBanner notice={notice} />
      <AccessReview key={app.version} app={app} upgrade busy={busy} submit={update} />
    </div>
  );
}

export function UninstallButton({ appId, title, installed }: { appId: string; title: string; installed: boolean }) {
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

  if (!installed && !notice) return null;
  return (
    <div className="space-y-2">
      {installed && <button type="button" className={BUTTON_SECONDARY} onClick={() => setOpen(true)}>Uninstall</button>}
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
