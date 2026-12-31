import Link from "next/link";
import { EditorPanel } from "../../../../../components/editor-panel.tsx";
import { BUTTON_SECONDARY } from "../../../../../components/page.tsx";
import { SectionCard } from "../../../../../components/settings-screen.tsx";
import { StatusBadge } from "../../../../../components/ui.tsx";
import { ReadOnlyNotice } from "../apps-header.tsx";
import type { AppTableRow } from "../apps-table.tsx";

export function DevelopPanel({ rows, owner, error }: { rows: AppTableRow[]; owner: boolean; error: string | null }) {
  return (
    <EditorPanel title="Develop apps" back="/settings/apps" footer={
      <Link href="/settings/apps" className={BUTTON_SECONDARY}>Done</Link>
    }>
      {!owner && <ReadOnlyNotice what="the apps in this store" />}
      {error ? <div role="alert" className="banner banner-err">{error}</div> : (
        <SectionCard title="Custom apps" actions={rows.length === 1 && rows[0] && (
          <Link className={BUTTON_SECONDARY} href={rows[0].href}>Open</Link>
        )}>
          {rows.length === 0 ? <p className="text-sm text-muted">No custom apps yet.</p> : (
            <ul className="settings-rows divide-y divide-line">
              {rows.map(row => (
                <li key={row.id}>
                  <Link href={row.href} className="flex items-center gap-2 px-4 py-3 text-sm hover:bg-hover">
                    <span className="min-w-0 flex-1 break-words">{row.title}</span>
                    <StatusBadge capitalize={false} label={row.accessChanged ? "Access changed" : row.installed ? "Installed" : "Not installed"}
                      tone={row.accessChanged ? "warning" : row.installed ? "success" : "neutral"} />
                    {rows.length > 1 && <span className="rounded border border-line px-2 py-1">Open</span>}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </SectionCard>
      )}
      {owner && <Link href="/settings/apps/develop/new" data-archway-action="cm.app.create" className={`${BUTTON_SECONDARY} w-full justify-center`}>Create app</Link>}
    </EditorPanel>
  );
}
