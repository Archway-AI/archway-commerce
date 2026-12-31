"use client";

// The Translate screen's editor: one tab per resource type, a filter by status, and per resource its fields with the default text on the left and
// the translation on the right. Edits stay in a draft until Save, which writes each changed resource once.
import { TriangleAlert } from "lucide-react";
import { CardHeader, CardTitle, SelectField } from "@archwayai/ui/ui";
import { requestLeave } from "../../../../../components/save-bar.tsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { callAdminApi } from "../../../../../components/governed-notice.tsx";
import { SaveBar } from "../../../../../components/save-bar.tsx";
import { inputClass, NoticeBanner, secondaryButton } from "../../../../../components/settings-screen.tsx";
import { EmptyState, StatusBadge } from "../../../../../components/ui.tsx";
import {
  FILTERS, RESOURCE_TABS, fieldRows, filterRows, pendingWrites,
  type Draft, type FieldRow, type Filter, type ResourceType, type TranslationList,
} from "./translate-model.ts";

type Notice = { kind: "ok" | "pending"; message: string } | { kind: "error"; title: string; message: string };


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
export async function saveAll(locale: string, type: ResourceType, rows: readonly FieldRow[], draft: Draft, onSettled?: (ids: string[]) => void): Promise<Notice> {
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
    const applied: string[] = [];
    for (const call of calls) {
      const res = await callAdminApi(`/translations/${type}/${write.resourceId}`, call).catch(() => null);
      if (!res || (!res.ok && !res.pending)) {
        const done = saved.map(label => `${label} was saved.`).join(" ");
        const partial = applied.length ? ` Saved fields on ${name}: ${applied.join(", ")}.` : "";
        const pending = held ? [...awaiting, name] : awaiting;
        const queued = pending.length ? ` Waiting for approval: ${pending.join(", ")}.` : "";
        const uncertain = !res || res.status >= 500;
        const title = uncertain ? `Save unconfirmed for ${name}` : `${name} could not be saved`;
        const reason = uncertain ? "Check this translation before trying again." : res.error ?? "We could not save this translation.";
        return { kind: "error", title, message: `${done} ${reason}${partial}${queued}`.trim() };
      }
      const keys = call.method === "PUT" ? write.upsert.map(item => item.key) : write.remove;
      const fields = rows.filter(row => row.resourceId === write.resourceId && keys.includes(row.key));
      onSettled?.(fields.map(row => row.id));
      if (res.pending) { waiting++; held = true; }
      else applied.push(...fields.map(row => row.label));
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
  const incomplete = new Set(rows.filter(row => row.status !== "translated").map(row => row.resourceId));
  const shown = filterRows(rows, filter);
  const dirty = pendingWrites(rows, draft).length > 0;
  const groups = [...new Map(shown.map((r) => [r.resourceId, r.resourceLabel])).entries()];

  async function save() {
    setBusy(true);
    setNotice(null);
    const settled = new Set<string>();
    const next = await saveAll(locale, type, rows, draft, ids => ids.forEach(id => settled.add(id)));
    setBusy(false);
    setNotice(next);
    setDraft(next.kind === "error" ? Object.fromEntries(Object.entries(draft).filter(([id]) => !settled.has(id))) : {});
    router.refresh();
  }

  return (
    <div className="space-y-5">
      <SaveBar alwaysVisible dirty={dirty} saving={busy} onSave={() => void save()} onDiscard={() => { setDraft({}); setNotice(null); }} action="cm.translation.upsert" gutter="settings" />
      {notice?.kind === "error" ? (
        <div role="alert" className="flex items-center gap-2.5 rounded-lg border border-line bg-surface-subtle px-4 py-3 text-sm">
          <TriangleAlert aria-hidden className="size-4 shrink-0 text-warning" />
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
            <strong className="font-medium">{notice.title}</strong>
            <span className="text-[13px] text-muted">{notice.message}</span>
          </div>
          {dirty && <button type="button" disabled={busy} className={`${secondaryButton} ml-auto shrink-0`} onClick={() => void save()}>Try again</button>}
        </div>
      ) : notice && <NoticeBanner notice={notice} />}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center rounded-[var(--radius-sm)] border border-line bg-surface py-px pl-3 text-[13px]">
          <span className="text-dim">Type</span>
          <SelectField className="!w-auto" triggerClassName="!h-7 !min-h-0 !border-0 !bg-transparent !px-1.5 !text-[13px] !font-medium !shadow-none" aria-label="Resource types" value={type}
            options={RESOURCE_TABS.map(t => ({ label: t.label, value: t.type }))}
            onValueChange={next => requestLeave(() => router.push(hrefFor(locale, next as ResourceType, filter)))} />
        </div>
        <div className="flex items-center rounded-[var(--radius-sm)] border border-line bg-surface py-px pl-3 text-[13px]">
          <span className="text-dim">Show</span>
          <SelectField className="!w-auto" triggerClassName="!h-7 !min-h-0 !border-0 !bg-transparent !px-1.5 !text-[13px] !font-medium !shadow-none" aria-label="Filter" value={filter}
            options={FILTERS.map(f => ({ label: f.label, value: f.value }))}
            onValueChange={next => requestLeave(() => router.push(hrefFor(locale, type, next as Filter, after)))} />
        </div>
        <span className="ml-auto text-[13px] text-muted">{incomplete.size} of {list.resources.length} {RESOURCE_TABS.find(t => t.type === type)?.label.toLowerCase()} need work</span>
      </div>
      {groups.length === 0 ? (
        <EmptyState
          title={rows.length === 0 ? "Nothing to translate here" : "No fields match this filter"}
          description={rows.length === 0 ? "Items of this type with text appear here." : "Choose All to see every field."}
        />
      ) : groups.map(([resourceId, label]) => (
        <section key={resourceId} aria-label={label} className="overflow-hidden rounded-[var(--radius-lg)] border border-line bg-surface">
          <CardHeader><CardTitle>{label || "Untitled"}</CardTitle></CardHeader>
          <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
            <table className="w-full table-fixed text-left text-sm max-sm:[overflow-wrap:anywhere] max-sm:[&_td]:px-1.5 max-sm:[&_th]:px-1.5">
              <thead>
                <tr className="border-b border-line text-xs text-dim">
                  <th scope="col" className="w-1/4 px-4 py-2.5 font-normal sm:w-[19%]">Field</th>
                  <th scope="col" className="px-4 py-2.5 font-normal">Default</th>
                  <th scope="col" className="w-2/5 px-4 py-2.5 font-normal sm:w-[46%]">Translation</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {shown.filter((r) => r.resourceId === resourceId).map((row) => {
                  const value = Object.hasOwn(draft, row.id) ? draft[row.id]! : row.saved;
                  const long = row.type === "HTML" || row.type === "MULTI_LINE_TEXT_FIELD";
                  const inputId = `t-${row.id}`;
                  return (
                    <tr key={row.id} className="align-middle">
                      <td className="px-4 py-3">
                        <span className="flex flex-col items-start gap-0.5 text-[13px] text-fg">
                          {row.label}
                          {row.status === "outdated" && <StatusBadge label="Outdated" tone="warning" />}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-[13px] leading-[18px]">
                        <span className="block whitespace-pre-wrap break-words text-fg">{row.source}</span>
                      </td>
                      <td className="px-4 py-3">
                        <label htmlFor={inputId} className="sr-only">{`${row.label} in this language`}</label>
                        <textarea id={inputId} rows={2} className={`${inputClass} block !h-14 resize-none !text-[13px] !leading-[18px] max-sm:px-1.5`}
                          value={value} disabled={busy}
                          onChange={(event) => {
                            const next = event.currentTarget.value;
                            setDraft((d) => ({ ...d, [row.id]: long ? next : next.replace(/[\r\n]/g, "") }));
                          }} />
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
