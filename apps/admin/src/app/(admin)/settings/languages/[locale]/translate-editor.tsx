"use client";

// The Translate screen's editor: one tab per resource type, a filter by status, and per resource its fields with the default text on the left and
// the translation on the right. Edits stay in a draft until Save, which writes each changed resource once.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { callAdminApi } from "../../../../../components/governed-notice.tsx";
import { SaveBar } from "../../../../../components/save-bar.tsx";
import { inputClass, NoticeBanner } from "../../../../../components/settings-screen.tsx";
import { EmptyState, StatusBadge } from "../../../../../components/ui.tsx";
import {
  FILTERS, RESOURCE_TABS, fieldRows, filterRows, pendingWrites, statusCounts,
  type Draft, type FieldRow, type Filter, type ResourceType, type TranslationList,
} from "./translate-model.ts";

type Notice = { kind: "ok" | "pending" | "error"; message: string };

const TAB = "rounded-[var(--radius-sm)] px-3 py-1.5 text-sm font-medium";

function hrefFor(locale: string, type: ResourceType, filter: Filter, after?: string | null) {
  const q = new URLSearchParams({ type });
  if (filter !== "all") q.set("filter", filter);
  if (after) q.set("after", after);
  return `/settings/languages/${encodeURIComponent(locale.toLowerCase())}?${q}`;
}

/**
 * Writes each resource's changes: the upserts in one PUT, the cleared fields in one DELETE. Stops at the first refusal and says what was saved
 * and what waits for approval. A resource counts as saved only when none of its writes is waiting.
 */
export async function saveAll(locale: string, type: ResourceType, rows: readonly FieldRow[], draft: Draft): Promise<Notice> {
  const writes = pendingWrites(rows, draft);
  const labels = new Map(rows.map((r) => [r.resourceId, r.resourceLabel]));
  const saved: string[] = [];
  const awaiting: string[] = [];
  let waiting = 0;
  for (const write of writes) {
    const name = labels.get(write.resourceId) ?? "this item";
    const calls = [
      ...(write.upsert.length ? [{ method: "PUT", body: { locale, translations: write.upsert } }] : []),
      ...(write.remove.length ? [{ method: "DELETE", body: { locale, keys: write.remove } }] : []),
    ];
    let held = false;
    for (const call of calls) {
      const res = await callAdminApi(`/translations/${type}/${write.resourceId}`, call).catch(() => null);
      if (!res) return { kind: "error", message: `We could not reach the server while saving ${name}. Reload the page to see what was saved.` };
      if (res.pending) { waiting++; held = true; continue; }
      if (!res.ok) {
        const done = saved.length ? ` Saved: ${saved.join(", ")}.` : "";
        const queued = awaiting.length ? ` Waiting for approval: ${awaiting.join(", ")}.` : "";
        return { kind: "error", message: `${name}: ${res.error ?? "We could not save this translation."}${done}${queued}` };
      }
    }
    (held ? awaiting : saved).push(name);
  }
  if (waiting) return { kind: "pending", message: `${waiting} change${waiting === 1 ? "" : "s"} need approval from an owner.` };
  return { kind: "ok", message: "Translations saved." };
}

export function TranslateEditor({ locale, type, filter, list, after }: {
  locale: string;
  type: ResourceType;
  filter: Filter;
  list: TranslationList;
  after: string | null;
}) {
  const router = useRouter();
  const [draft, setDraft] = useState<Draft>({});
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const rows = useMemo(() => fieldRows(list.resources), [list.resources]);
  const counts = statusCounts(rows);
  const shown = filterRows(rows, filter);
  const dirty = pendingWrites(rows, draft).length > 0;
  const groups = [...new Map(shown.map((r) => [r.resourceId, r.resourceLabel])).entries()];

  async function save() {
    setBusy(true);
    setNotice(null);
    const next = await saveAll(locale, type, rows, draft);
    setBusy(false);
    setNotice(next);
    if (next.kind !== "error") setDraft({});
    router.refresh();
  }

  return (
    <div className="space-y-4">
      <SaveBar dirty={dirty} saving={busy} onSave={() => void save()} onDiscard={() => { setDraft({}); setNotice(null); }} action="cm.translation.upsert" gutter="settings" />
      {notice && <NoticeBanner notice={notice} />}
      <nav aria-label="Resource types" className="flex flex-wrap gap-1">
        {RESOURCE_TABS.map((tab) => (
          <Link key={tab.type} href={hrefFor(locale, tab.type, filter)} aria-current={tab.type === type ? "page" : undefined}
            className={tab.type === type ? `${TAB} bg-surface-strong text-fg` : `${TAB} text-muted hover:text-fg`}>
            {tab.label}
          </Link>
        ))}
      </nav>
      <nav aria-label="Filter" className="flex flex-wrap gap-1">
        {FILTERS.map((f) => (
          <Link key={f.value} href={hrefFor(locale, type, f.value, after)} aria-current={f.value === filter ? "page" : undefined}
            className={f.value === filter ? `${TAB} bg-surface-strong text-fg` : `${TAB} text-muted hover:text-fg`}>
            {f.label} ({counts[f.value]})
          </Link>
        ))}
      </nav>
      {groups.length === 0 ? (
        <EmptyState
          title={rows.length === 0 ? "Nothing to translate here" : "No fields match this filter"}
          description={rows.length === 0 ? "Items of this type with text appear here." : "Choose All to see every field."}
        />
      ) : groups.map(([resourceId, label]) => (
        <section key={resourceId} aria-label={label} className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
          <h2 className="border-b border-line px-4 py-2 text-sm font-semibold text-fg">{label || "Untitled"}</h2>
          <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
            <table className="w-full table-fixed text-left text-sm">
              <thead>
                <tr className="border-b border-line text-xs text-muted">
                  <th scope="col" className="w-1/2 px-4 py-2 font-medium">Default</th>
                  <th scope="col" className="w-1/2 px-4 py-2 font-medium">Translation</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {shown.filter((r) => r.resourceId === resourceId).map((row) => {
                  const value = Object.hasOwn(draft, row.id) ? draft[row.id]! : row.saved;
                  const long = row.type === "HTML" || row.type === "MULTI_LINE_TEXT_FIELD";
                  const inputId = `t-${row.id}`;
                  return (
                    <tr key={row.id} className="align-top">
                      <td className="px-4 py-3">
                        <span className="mb-1 flex items-center gap-2 text-xs font-medium text-muted">
                          {row.label}
                          {row.status === "outdated" && <StatusBadge label="Outdated" tone="warning" />}
                        </span>
                        <span className="block whitespace-pre-wrap break-words text-fg">{row.source}</span>
                      </td>
                      <td className="px-4 py-3">
                        <label htmlFor={inputId} className="sr-only">{`${row.label} in this language`}</label>
                        {long ? (
                          <textarea id={inputId} rows={row.type === "HTML" ? 5 : 3} className={inputClass} value={value} disabled={busy}
                            onChange={(e) => setDraft((d) => ({ ...d, [row.id]: e.target.value }))} />
                        ) : (
                          <input id={inputId} type="text" className={inputClass} value={value} disabled={busy}
                            onChange={(e) => setDraft((d) => ({ ...d, [row.id]: e.target.value }))} />
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      ))}
      {(after || list.pageInfo.hasNextPage) && (
        <div className="flex gap-3 text-sm">
          {after && <Link href={hrefFor(locale, type, filter)} className="font-medium text-fg underline underline-offset-4">First page</Link>}
          {list.pageInfo.hasNextPage && list.pageInfo.endCursor && (
            <Link href={hrefFor(locale, type, filter, list.pageInfo.endCursor)} className="font-medium text-fg underline underline-offset-4">Next page</Link>
          )}
        </div>
      )}
    </div>
  );
}
