"use client";

// Small pieces both webhook screens use: the signing secret line, the notice for a person who can look and not change, and the table cells.
import { useState, type ReactNode } from "react";
import Link from "next/link";
import { Eye, EyeOff } from "lucide-react";
import { CopyButton, NoticeBanner, type Notice } from "../../apps/apps-ui.tsx";
import { webhookAction } from "./actions.ts";
import { BUTTON_SECONDARY } from "../../../../../components/page.tsx";

const HIDDEN_SECRET = "whsec_••••••••••••••••••••••••••••••••";

/** Fetch the signing secret only when the owner asks to reveal it. */
export function SigningSecretLine({ owner }: { owner: boolean }) {
  const [secret, setSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  async function reveal() {
    setBusy(true);
    setNotice(null);
    const res = await webhookAction<{ signingSecret: string }>({ kind: "secret" });
    setBusy(false);
    if (!res.ok) return setNotice(res.notice.kind === "error" ? res.notice : { kind: "error", message: "The signing secret could not be read." });
    setSecret(res.data.signingSecret);
  }

  if (!owner) {
    return <p className="text-sm text-muted">Your webhooks are signed with a secret. Only an owner can see it.</p>;
  }
  return (
    <div className="space-y-2" data-testid="signing-secret">
      <NoticeBanner notice={notice} />
      <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
        <p className="text-sm text-fg">Your webhooks will be signed with</p>
        <code className="min-w-0 break-all rounded-[var(--radius-md)] border border-line-strong bg-bg px-2.5 py-1 font-mono text-xs text-fg" data-testid="signing-secret-value">
          {secret ?? HIDDEN_SECRET}
        </code>
        {secret ? (
          <>
            <CopyButton value={secret} />
            <button type="button" className={BUTTON_SECONDARY} onClick={() => setSecret(null)}>
              <EyeOff className="size-3.5" aria-hidden />
              Hide
            </button>
          </>
        ) : (
          <button type="button" className={BUTTON_SECONDARY} onClick={reveal} disabled={busy}>
            <Eye className="size-3.5" aria-hidden />
            {busy ? "Loading…" : "Reveal"}
          </button>
        )}
      </div>
      <p className="text-xs text-muted">
        To make a new secret, replace the webhook signing key in{" "}
        <Link href="/settings/archway/api-access" className="font-medium text-fg underline underline-offset-4">API and MCP access</Link>.
      </p>
    </div>
  );
}

/** The one-line notice a person without the owner role sees above a screen they can read and not change. */
export function ReadOnlyNotice({ what }: { what: string }) {
  return (
    <div role="status" className="banner banner-info mb-4">
      <p className="font-medium text-fg">You can view {what}.</p>
      <p className="mt-0.5 text-xs text-muted">Only an owner can create, change, test or delete a webhook.</p>
    </div>
  );
}

// ---- table pieces ---------------------------------------------------------------------------------------------------------
// A table on a wide screen, a stack of labelled lines on a narrow one. The grid is on the row, so a cell keeps its role either way.

export function HeaderRow({ columns, labels }: { columns: string; labels: readonly (string | null)[] }) {
  return (
    <div role="row" className={`hidden border-b border-line bg-surface-strong px-4 py-2 text-xs font-medium text-muted xl:grid xl:gap-x-3 sm:px-5 ${columns}`}>
      {labels.map((label, index) => (
        <div key={index} role="columnheader" className={label ? undefined : "sr-only"}>
          {label ?? "Actions"}
        </div>
      ))}
    </div>
  );
}

export function Row({ columns, children }: { columns: string; children: ReactNode }) {
  return (
    <div role="row" className={`grid gap-x-3 gap-y-1.5 border-b border-line px-4 py-3 last:border-b-0 sm:px-5 xl:items-center ${columns}`}>
      {children}
    </div>
  );
}

/** One cell. Under xl it shows its label before its content; from xl up the header row carries the label. */
export function Cell({ label, children, className = "" }: { label?: string; children: ReactNode; className?: string }) {
  return (
    <div role="cell" className={`min-w-0 text-sm text-fg ${className}`}>
      {label && <span className="mr-2 text-xs text-muted xl:hidden">{label}</span>}
      {children}
    </div>
  );
}
