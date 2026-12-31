"use client";

import Link from "next/link";
import { useState, type FormEvent } from "react";
import { Card, StatusBadge } from "../../../../../components/ui.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../../components/page.tsx";
import { appHref, describeScope } from "../../../../../lib/apps.ts";
import type { AppSourceInspectResponse, AppWriteResponse } from "../../../../../lib/engine-types.ts";
import { appRequest, NoticeBanner, ShownOnce, type Notice } from "../apps-ui.tsx";

export function buildSourceInstallBody(
  source: string,
  inspected: Pick<AppSourceInspectResponse, "pinnedSha" | "manifestSha256" | "artifactSha256">,
  opts: { enableFunctions: boolean; connectPixels: boolean },
) {
  return {
    source,
    ...(inspected.pinnedSha ? { expectedSha: inspected.pinnedSha } : {}),
    expectedManifestSha256: inspected.manifestSha256,
    ...(inspected.artifactSha256 ? { expectedArtifactSha256: inspected.artifactSha256 } : {}),
    enableFunctions: opts.enableFunctions,
    connectPixels: opts.connectPixels,
  };
}

export function GithubInstallFlow() {
  const [sourceInput, setSourceInput] = useState("");
  const [inspecting, setInspecting] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [inspected, setInspected] = useState<AppSourceInspectResponse | null>(null);
  const [enableFunctions, setEnableFunctions] = useState(false);
  const [connectPixels, setConnectPixels] = useState(false);
  const [installed, setInstalled] = useState<AppWriteResponse | null>(null);

  async function onInspect(e: FormEvent) {
    e.preventDefault();
    const trimmed = sourceInput.trim();
    if (!trimmed) {
      setNotice({ kind: "error", message: "Enter a GitHub repository (owner/repo or owner/repo@tag) or HTTPS manifest URL." });
      return;
    }
    setInspecting(true);
    setNotice(null);
    setInspected(null);
    setInstalled(null);
    const res = await appRequest<AppSourceInspectResponse>("/apps/inspect-source", {
      method: "POST",
      body: { source: trimmed },
    });
    setInspecting(false);
    if (!res.ok) return setNotice(res.notice);
    setInspected(res.data);
  }

  async function onInstall() {
    if (!inspected) return;
    setInstalling(true);
    setNotice(null);
    const res = await appRequest<AppWriteResponse>("/apps/install-source", {
      method: "POST",
      body: buildSourceInstallBody(sourceInput.trim(), inspected, { enableFunctions, connectPixels }),
    });
    setInstalling(false);
    if (!res.ok) return setNotice(res.notice);
    setInstalled(res.data);
    setNotice({ kind: "ok", message: `${res.data.app.title} was installed.` });
  }

  if (installed) {
    const detailHref = appHref(installed.app);
    return (
      <div className="space-y-4">
        <NoticeBanner notice={notice} />
        <Card title="App installed" description="Save any one-time credentials shown below before leaving this page.">
          <div className="space-y-4">
            <dl className="grid gap-3 sm:grid-cols-3">
              <div>
                <dt className="text-xs text-muted">App</dt>
                <dd className="mt-0.5 text-sm font-medium text-fg">{installed.app.title}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Version</dt>
                <dd className="mt-0.5 text-sm text-fg tabular-nums">{installed.app.source?.version ?? "—"}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Pinned commit</dt>
                <dd className="mt-0.5 font-mono text-xs text-fg">{installed.app.source?.pinnedSha?.slice(0, 12) ?? "Manifest URL"}</dd>
              </div>
            </dl>
            {installed.clientSecret && (
              <ShownOnce
                label="Client secret"
                value={installed.clientSecret}
                warning="Copy this client secret now. You can reveal it again from API credentials as an owner."
              />
            )}
            {installed.accessToken && (
              <ShownOnce
                label="Admin API access token"
                value={installed.accessToken}
                warning="Copy this access token now. It is shown only once and cannot be retrieved later."
              />
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Link href={detailHref} className={BUTTON_PRIMARY}>Open app details</Link>
              <Link href="/settings/apps" className={BUTTON_SECONDARY}>Back to Apps</Link>
            </div>
          </div>
        </Card>
      </div>
    );
  }

  const commerce = inspected?.manifest.extends.commerce;
  const scopes = commerce?.oauth?.scopes ?? [];
  const webhooks = commerce?.webhooks ?? [];
  const functions = commerce?.functions ?? [];
  const checkoutBlocks = commerce?.checkoutBlocks ?? [];
  const pixels = commerce?.pixels ?? [];
  const metafields = commerce?.metafields ?? [];

  return (
    <div className="space-y-4">
      <NoticeBanner notice={notice} />
      <Card
        title="Repository or manifest URL"
        description="Install an archway.app.v1 app directly from GitHub without a central marketplace. Every install pins the exact commit SHA and verifies every Wasm and pixel SHA-256 hash."
      >
        <form onSubmit={onInspect} className="space-y-3">
          <div>
            <label htmlFor="github-app-source" className="block text-xs font-medium text-fg">
              GitHub repo or manifest URL
            </label>
            <input
              id="github-app-source"
              type="text"
              value={sourceInput}
              onChange={(e) => setSourceInput(e.target.value)}
              placeholder="owner/repo or owner/repo@v1.0.0 or https://example.com/archway-app.json"
              className="mt-1 w-full rounded-[var(--radius-md)] border border-line-strong bg-bg px-3 py-2 font-mono text-sm text-fg placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-fg"
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" disabled={inspecting} className={BUTTON_PRIMARY}>
              {inspecting ? "Inspecting…" : "Inspect repository"}
            </button>
          </div>
        </form>
      </Card>

      {inspected && (
        <Card
          title={inspected.manifest.name}
          description={inspected.manifest.description}
        >
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge label={`v${inspected.manifest.version}`} tone="neutral" />
              <StatusBadge label={inspected.manifest.slug} tone="neutral" />
              {inspected.plan.piiAccess && <StatusBadge label="Customer PII access" tone="warning" />}
              {!inspected.plan.installable && <StatusBadge label="Not installable here" tone="danger" />}
            </div>

            {inspected.plan.blockers.length > 0 && (
              <div role="alert" className="banner banner-err space-y-1">
                {inspected.plan.blockers.map((b) => <p key={b} className="text-sm">{b}</p>)}
              </div>
            )}

            {inspected.warnings.length > 0 && (
              <div role="status" className="banner banner-warn space-y-1">
                {inspected.warnings.map((w) => <p key={w} className="text-sm">{w}</p>)}
              </div>
            )}

            {inspected.existingApp && (
              <div role="status" className="banner banner-warn flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm">An app with slug <code className="font-mono text-xs">{inspected.manifest.slug}</code> is already registered in this store.</p>
                <Link href={appHref(inspected.existingApp)} className={BUTTON_SECONDARY}>Open existing app</Link>
              </div>
            )}

            <dl className="grid gap-3 rounded-[var(--radius-md)] border border-line bg-bg p-3 sm:grid-cols-3">
              <div>
                <dt className="text-xs text-muted">Developer</dt>
                <dd className="mt-0.5 text-sm text-fg">{inspected.manifest.developer.name}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Pinned commit SHA</dt>
                <dd className="mt-0.5 break-all font-mono text-xs text-fg">{inspected.pinnedSha ?? "Direct HTTPS manifest"}</dd>
              </div>
              <div>
                <dt className="text-xs text-muted">Manifest SHA-256</dt>
                <dd className="mt-0.5 break-all font-mono text-xs text-fg">{inspected.manifestSha256.slice(0, 16)}…</dd>
              </div>
            </dl>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-[var(--radius-md)] border border-line p-3">
                <p className="text-xs font-medium text-fg">Commerce extensions to install</p>
                <ul className="mt-2 space-y-1.5 text-xs text-muted tabular-nums">
                  <li>OAuth permissions: <span className="font-medium text-fg">{scopes.length}</span></li>
                  <li>Webhook subscriptions: <span className="font-medium text-fg">{webhooks.length}</span></li>
                  <li>Wasm functions: <span className="font-medium text-fg">{functions.length}</span></li>
                  <li>Checkout blocks: <span className="font-medium text-fg">{checkoutBlocks.length}</span></li>
                  <li>Custom pixels: <span className="font-medium text-fg">{pixels.length}</span></li>
                  <li>Metafield definitions: <span className="font-medium text-fg">{metafields.length}</span></li>
                </ul>
              </div>
              <div className="rounded-[var(--radius-md)] border border-line p-3">
                <p className="text-xs font-medium text-fg">Outbound hosts</p>
                {inspected.plan.outboundHosts.length === 0 ? (
                  <p className="mt-2 text-xs text-muted">None (zero-host extension — runs entirely inside Commerce).</p>
                ) : (
                  <ul className="mt-2 space-y-1 font-mono text-xs text-fg">
                    {inspected.plan.outboundHosts.map((host) => <li key={host}>{host}</li>)}
                  </ul>
                )}
              </div>
            </div>

            {scopes.length > 0 && (
              <div>
                <p className="mb-1.5 text-xs font-medium text-fg">Permissions requested</p>
                <ul className="divide-y divide-line rounded-[var(--radius-md)] border border-line">
                  {scopes.map((handle) => (
                    <li key={handle} className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-xs">
                      <span className="text-fg">{describeScope(handle)}</span>
                      <code className="font-mono text-muted">{handle}</code>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {functions.length > 0 && (
              <div>
                <p className="mb-1.5 text-xs font-medium text-fg">Wasm functions</p>
                <ul className="divide-y divide-line rounded-[var(--radius-md)] border border-line">
                  {functions.map((fn) => (
                    <li key={fn.handle} className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 text-xs">
                      <span className="text-fg">{fn.title} <span className="text-muted">({fn.target})</span></span>
                      <code className="font-mono text-muted">{fn.sha256.slice(0, 12)}</code>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {inspected.plan.skippedHosts.length > 0 && (
              <p className="text-xs text-muted">
                This package also declares extensions for {inspected.plan.skippedHosts.join(", ")}, which are not active in this Commerce store.
              </p>
            )}

            {inspected.plan.installable && !inspected.existingApp && (
              <div className="space-y-3 border-t border-line pt-3">
                {functions.length > 0 && (
                  <label className="flex items-center gap-2 text-xs text-fg">
                    <input
                      type="checkbox"
                      checked={enableFunctions}
                      onChange={(e) => setEnableFunctions(e.target.checked)}
                    />
                    Enable Wasm functions immediately (otherwise installed disabled for safe review)
                  </label>
                )}
                {pixels.length > 0 && (
                  <label className="flex items-center gap-2 text-xs text-fg">
                    <input
                      type="checkbox"
                      checked={connectPixels}
                      onChange={(e) => setConnectPixels(e.target.checked)}
                    />
                    Connect custom pixels immediately (otherwise installed disconnected)
                  </label>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={installing}
                    onClick={onInstall}
                    className={BUTTON_PRIMARY}
                  >
                    {installing ? "Installing…" : `Install ${inspected.manifest.name}`}
                  </button>
                </div>
              </div>
            )}
          </div>
        </Card>
      )}
    </div>
  );
}
