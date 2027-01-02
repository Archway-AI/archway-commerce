"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Card, StatusBadge } from "../../../../components/ui.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { formatOwnedResources, formatRelativeDate } from "../../../../lib/apps.ts";
import type { AppSourceInspectResponse, AppSourceView, AppView, AppWriteResponse } from "../../../../lib/engine-types.ts";
import { appRequest, NoticeBanner, type Notice } from "./apps-ui.tsx";

export function isSourceUpgradeUnchanged(
  source: Pick<AppSourceView, "manifestSha256" | "pinnedSha" | "artifactSha256">,
  candidate: Pick<AppSourceInspectResponse, "manifestSha256" | "pinnedSha" | "artifactSha256" | "upgradeDiff"> | null,
): boolean {
  if (!candidate) return false;
  if (candidate.manifestSha256 !== source.manifestSha256) return false;
  if (candidate.pinnedSha !== source.pinnedSha) return false;
  if (source.artifactSha256 && candidate.artifactSha256 && candidate.artifactSha256 !== source.artifactSha256) return false;
  const diff = candidate.upgradeDiff;
  if (diff?.requiresReconsent) return false;
  if (diff && (diff.addedOrChangedWasm.length > 0 || diff.addedOrChangedPixels.length > 0)) return false;
  return true;
}

export function candidateAppSource(
  source: Pick<AppSourceView, "kind" | "spec" | "repo" | "ref">,
  refInput: string,
): string {
  const ref = refInput.trim() || "HEAD";
  const spec = source.spec?.trim() ?? "";
  if (source.kind === "url" || /^https?:\/\//i.test(spec)) {
    return spec;
  }
  if (/^github:/i.test(spec)) {
    const withoutPrefix = spec.slice("github:".length);
    const atIdx = withoutPrefix.indexOf("@");
    const target = (atIdx >= 0 ? withoutPrefix.slice(0, atIdx) : withoutPrefix).trim();
    if (target) return `github:${target}@${ref}`;
  }
  if (source.repo?.trim()) {
    return `github:${source.repo.trim()}@${ref}`;
  }
  return spec;
}

export function buildSourceUpgradeBody(
  source: string,
  candidate: Pick<AppSourceInspectResponse, "pinnedSha" | "manifestSha256" | "artifactSha256" | "diffHash">,
) {
  return {
    source,
    ...(candidate.pinnedSha ? { expectedSha: candidate.pinnedSha } : {}),
    expectedManifestSha256: candidate.manifestSha256,
    ...(candidate.artifactSha256 ? { expectedArtifactSha256: candidate.artifactSha256 } : {}),
    ...(candidate.diffHash ? { acknowledgeDiffHash: candidate.diffHash } : {}),
  };
}

export function AppSourcePanel({ app, owner }: { app: AppView; owner: boolean }) {
  const router = useRouter();
  const source = app.source;
  const [refInput, setRefInput] = useState(source?.ref ?? "HEAD");
  const [checking, setChecking] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [candidate, setCandidate] = useState<AppSourceInspectResponse | null>(null);
  const [reconsented, setReconsented] = useState(false);

  if (!source) return null;

  const ownedSummary = formatOwnedResources(app.ownedResources);
  const isGithubSource = source.kind === "github" || Boolean(source.repo);
  const candidateSource = candidateAppSource(source, refInput);

  async function checkUpdates() {
    setChecking(true);
    setNotice(null);
    setCandidate(null);
    setReconsented(false);
    const res = await appRequest<AppSourceInspectResponse>("/apps/inspect-source", {
      method: "POST",
      body: { source: candidateSource, appId: app.id },
    });
    setChecking(false);
    if (!res.ok) return setNotice(res.notice);
    setCandidate(res.data);
  }

  async function applyUpgrade() {
    if (!candidate) return;
    setUpgrading(true);
    setNotice(null);
    const res = await appRequest<AppWriteResponse>(`/apps/${encodeURIComponent(app.id)}/upgrade-source`, {
      method: "POST",
      body: buildSourceUpgradeBody(candidateSource, candidate),
    });
    setUpgrading(false);
    if (!res.ok) return setNotice(res.notice);
    setCandidate(null);
    setNotice({ kind: "ok", message: `Upgraded to v${res.data.app.source?.version ?? candidate.manifest.version}.` });
    router.refresh();
  }

  const diff = candidate?.upgradeDiff;
  const unchanged = isSourceUpgradeUnchanged(source, candidate);

  return (
    <Card
      title="Repository source & upgrades"
      description="Pinned commit and owned extensions installed from archway.app.v1."
    >
      <div className="space-y-4">
        <NoticeBanner notice={notice} />
        <dl className="grid gap-3 sm:grid-cols-2">
          <div>
            <dt className="text-xs text-muted">Source</dt>
            <dd className="mt-0.5 break-all font-mono text-xs text-fg">{source.spec ?? source.repo ?? "—"}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted">Pinned commit</dt>
            <dd className="mt-0.5 break-all font-mono text-xs text-fg">{source.pinnedSha ?? "Direct HTTPS manifest"}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted">Version</dt>
            <dd className="mt-0.5 text-sm text-fg tabular-nums">{source.version ? `v${source.version}` : "—"}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted">Last synced</dt>
            <dd className="mt-0.5 text-sm text-fg">{formatRelativeDate(source.syncedAt)}</dd>
          </div>
          {ownedSummary && (
            <div className="sm:col-span-2">
              <dt className="text-xs text-muted">Managed extensions (removed on uninstall)</dt>
              <dd className="mt-0.5 text-sm text-fg tabular-nums">{ownedSummary}</dd>
            </div>
          )}
        </dl>

        {owner && (
          <div className="flex flex-wrap items-end gap-2 border-t border-line pt-3">
            {isGithubSource && (
              <div className="min-w-44 flex-1">
                <label htmlFor="upgrade-ref-input" className="block text-xs text-muted">Branch, tag, or commit SHA</label>
                <input
                  id="upgrade-ref-input"
                  type="text"
                  value={refInput}
                  onChange={(e) => setRefInput(e.target.value)}
                  className="mt-1 w-full rounded-[var(--radius-md)] border border-line-strong bg-bg px-2.5 py-1.5 font-mono text-xs text-fg"
                />
              </div>
            )}
            <button type="button" onClick={checkUpdates} disabled={checking} className={BUTTON_SECONDARY}>
              {checking ? "Checking…" : "Check for updates"}
            </button>
          </div>
        )}

        {candidate && (
          <div className="space-y-3 rounded-[var(--radius-md)] border border-line bg-bg p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-fg">
                {unchanged ? "Already up to date" : `Candidate v${candidate.manifest.version}`}
              </span>
              {candidate.pinnedSha && (
                <code className="font-mono text-xs text-muted">{candidate.pinnedSha.slice(0, 12)}</code>
              )}
              {diff?.requiresReconsent && <StatusBadge label="Re-consent required" tone="warning" />}
            </div>

            {diff && !unchanged && (
              <ul className="space-y-1 text-xs text-muted">
                {diff.addedScopes.length > 0 && <li>Added permissions: <code className="font-mono text-fg">{diff.addedScopes.join(", ")}</code></li>}
                {diff.removedScopes.length > 0 && <li>Removed permissions: <code className="font-mono text-fg">{diff.removedScopes.join(", ")}</code></li>}
                {diff.addedOutboundHosts.length > 0 && <li>New outbound hosts: <code className="font-mono text-fg">{diff.addedOutboundHosts.join(", ")}</code></li>}
                {diff.addedWebhooks.length > 0 && <li>New webhooks: <code className="font-mono text-fg">{diff.addedWebhooks.join(", ")}</code></li>}
                {diff.addedOrChangedWasm.length > 0 && <li>Updated Wasm functions: <code className="font-mono text-fg">{diff.addedOrChangedWasm.join(", ")}</code></li>}
                {diff.addedOrChangedPixels.length > 0 && <li>Updated custom pixels: <code className="font-mono text-fg">{diff.addedOrChangedPixels.join(", ")}</code></li>}
                {diff.addedCheckoutBlocks.length > 0 && <li>New checkout blocks: <code className="font-mono text-fg">{diff.addedCheckoutBlocks.join(", ")}</code></li>}
                {!diff.requiresReconsent && <li>No new permissions, outbound hosts, or executable code changes.</li>}
              </ul>
            )}

            {!unchanged && (
              <div className="space-y-2 pt-1">
                {diff?.requiresReconsent && (
                  <label className="flex items-center gap-2 text-xs text-fg">
                    <input
                      type="checkbox"
                      checked={reconsented}
                      onChange={(e) => setReconsented(e.target.checked)}
                    />
                    I have reviewed the added permissions, hosts, and code hash changes above.
                  </label>
                )}
                <button
                  type="button"
                  disabled={upgrading || (Boolean(diff?.requiresReconsent) && !reconsented)}
                  onClick={applyUpgrade}
                  className={BUTTON_PRIMARY}
                >
                  {upgrading ? "Applying upgrade…" : "Apply upgrade"}
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}
