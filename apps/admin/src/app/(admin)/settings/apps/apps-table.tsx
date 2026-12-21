"use client";

// The one table of Settings > Apps: the app (name, who made it, when it was installed) and a "..." menu per row.
// Uninstall is the only change made here, and it asks first. Its answer shows above the list (apps-notice.tsx), not in this table, which leaves
// the page when the view empties. Everything else about an app is on its own page.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { AppWriteResponse } from "../../../../lib/engine-types.ts";
import { StatusBadge } from "../../../../components/ui.tsx";
import { useAppsNotice } from "./apps-notice.tsx";
import { appRequest, ConfirmDialog } from "./apps-ui.tsx";
import { RowMenu, type RowMenuItem } from "./row-menu.tsx";

export type AppTableRow = {
  id: string;
  title: string;
  href: string;
  /** "Custom app by Acme". */
  byline: string;
  /** "Installed Dec 3" or "Not installed. Added Dec 3". */
  detail: string;
  accessChanged: boolean;
  canUninstall: boolean;
};

export function AppsTable({ rows }: { rows: readonly AppTableRow[] }) {
  const router = useRouter();
  const [target, setTarget] = useState<AppTableRow | null>(null);
  const [busy, setBusy] = useState(false);
  const { setNotice } = useAppsNotice();

  async function uninstall() {
    if (!target) return;
    setBusy(true);
    const res = await appRequest<AppWriteResponse>(`/apps/${encodeURIComponent(target.id)}/uninstall`, { method: "POST", body: {} });
    setBusy(false);
    const title = target.title;
    setTarget(null);
    if (!res.ok) return setNotice(res.notice);
    setNotice({ kind: "ok", message: `${title} was uninstalled.` });
    router.refresh();
  }

  const menu = (row: AppTableRow): RowMenuItem[] => [
    { label: "View details", href: row.href },
    ...(row.canUninstall ? [{ label: "Uninstall", destructive: true, onSelect: () => { setNotice(null); setTarget(row); } }] : []),
  ];

  return (
    <>
      <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs text-muted">
              <th scope="col" className="px-4 py-2 font-medium">App</th>
              <th scope="col" className="w-12 px-2 py-2"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map((row) => (
              <tr key={row.id}>
                <td className="min-w-0 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <Link href={row.href} className="break-words font-medium text-fg hover:underline">{row.title}</Link>
                    {row.accessChanged && <StatusBadge label="Access changed" tone="warning" />}
                  </div>
                  <p className="break-words text-xs text-muted">{row.byline}</p>
                  <p className="text-xs text-muted">{row.detail}</p>
                </td>
                <td className="px-2 py-3 text-right align-top"><RowMenu label={`More actions for ${row.title}`} items={menu(row)} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ConfirmDialog
        open={target !== null}
        onOpenChange={(open) => { if (!open) setTarget(null); }}
        title={`Uninstall ${target?.title ?? "app"}?`}
        description="The app loses its access to this store. Its access tokens stop working and its webhooks are removed. You can install it again later."
        confirmLabel="Uninstall"
        destructive
        busy={busy}
        onConfirm={uninstall}
      />
    </>
  );
}
