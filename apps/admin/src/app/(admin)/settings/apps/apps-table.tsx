"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { ChevronRight, Search } from "lucide-react";
import { StatusBadge } from "../../../../components/ui.tsx";
import { AppsViewTabs, type AppsView } from "./apps-header.tsx";

export type AppTableRow = {
  id: string;
  title: string;
  href: string;
  /** "Custom app by Acme". */
  byline: string;
  /** Optional GitHub source label, e.g. "northwind/vip-app @ 1111111". */
  sourceLabel?: string | null;
  /** Optional manifest version label, e.g. "v1.0.0". */
  versionLabel?: string | null;
  /** Optional summary of installed extensions, e.g. "1 function · 1 checkout block". */
  ownedSummary?: string | null;
  /** "Installed Dec 3" or "Not installed. Added Dec 3". */
  detail: string;
  installed: boolean;
  accessChanged: boolean;
  typeLabel: string;
};

export function AppsTable({ rows, active, empty }: {
  rows: readonly AppTableRow[];
  active: AppsView;
  empty?: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const shown = rows.filter(row => `${row.title} ${row.byline} ${row.typeLabel}`.toLowerCase().includes(query.trim().toLowerCase()));
  return (
    <section aria-label="Apps" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <AppsViewTabs active={active} />
        <label className="flex w-full items-center gap-2 rounded-md border border-line bg-surface px-3 py-1.5 focus-within:ring-2 sm:w-60 md:h-8 md:py-0">
          <Search className="size-4 text-muted" aria-hidden />
          <input type="search" aria-label="Search apps" placeholder="Search apps" value={query}
            onChange={e => setQuery(e.target.value)} className="min-w-0 flex-1 border-0! bg-transparent! p-0! text-[13px] shadow-none! outline-none md:h-full" />
        </label>
      </div>
      <div className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
        {rows.length === 0 ? empty : !shown.length ? <p role="status" className="p-4 text-sm">No matching apps.</p> : (
      <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs text-dim">
              <th scope="col" className="px-4 py-2.5 font-normal">App</th>
              <th scope="col" className="w-32 py-2.5 font-normal sm:w-48">Status</th>
              <th scope="col" className="w-8 px-2 py-2"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {shown.map((row) => (
              <tr key={row.id} className="relative hover:bg-hover">
                <td className="min-w-0 px-4 py-3">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <Link href={row.href} title={`${row.byline} · ${row.detail}`} className="font-medium text-fg [overflow-wrap:anywhere] after:absolute after:inset-0 hover:underline">{row.title}</Link>
                    {row.versionLabel && <StatusBadge label={row.versionLabel} tone="neutral" />}

                  </div>
                  <p className="break-words text-[13px] text-muted">{row.typeLabel}</p>
                  {row.sourceLabel && (
                    <p className="mt-0.5 break-all font-mono text-[11px] text-muted">{row.sourceLabel}</p>
                  )}
                  {row.ownedSummary && <p className="text-xs text-muted">{row.ownedSummary}</p>}
                </td>
                <td><StatusBadge capitalize={false} label={row.accessChanged ? "Access changed" : row.installed ? "Installed" : "Not installed"} tone={row.accessChanged ? "warning" : row.installed ? "success" : "neutral"} /></td>
                <td className="pr-4"><ChevronRight className="size-4 text-muted" aria-hidden /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
        )}
      </div>
    </section>
  );
}
