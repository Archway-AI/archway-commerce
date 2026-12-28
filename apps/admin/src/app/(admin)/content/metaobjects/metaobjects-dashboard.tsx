"use client";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { Layers, Search, TriangleAlert } from "lucide-react";
import { PlainBadge } from "../../../../components/badges.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { Card } from "../../../../components/ui.tsx";
import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { MetricStrip, SelectField } from "@archwayai/ui/ui";
import type { MetaobjectDefinitionView } from "../../../../lib/custom-data.ts";
import {
  entryChangeLabel,
  type EntryOutcome,
  entryDisplayName,
  filterMetaobjectEntries,
  summarizeMetaobjects,
  type MetaobjectEntryView,
} from "../../../../lib/metaobjects.ts";
import { relativeDate } from "../../../../lib/relative.ts";

export function MetaobjectsDashboard({
  definitions,
  entries,
  timeZone,
  initialView,
  initialType,
  initialStatus,
  initialQuery,
}: {
  definitions: readonly MetaobjectDefinitionView[];
  entries: readonly MetaobjectEntryView[];
  timeZone: string;
  initialView: "definitions" | "all";
  initialType: string;
  initialStatus: string;
  initialQuery: string;
}) {
  const router = useRouter();
  const [view, setView] = useState<"definitions" | "all">(initialView);
  const [typeFilter, setTypeFilter] = useState(initialType);
  const [statusFilter, setStatusFilter] = useState(initialStatus);
  const [q, setQ] = useState(initialQuery);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [showSelectedOnly, setShowSelectedOnly] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState<{ name: string; feedback: ActionFeedback }[]>([]);
  const [publish, setPublish] = useState(false);
  const [limit, setLimit] = useState(5);
  const [results, setResults] = useState(new Map<string, { label: string; outcome: EntryOutcome }>());
  const [resultTitle, setResultTitle] = useState("");
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  const summary = useMemo(() => summarizeMetaobjects(definitions, entries), [definitions, entries]);
  const defsByType = useMemo(() => new Map(definitions.map((d) => [d.type, d])), [definitions]);

  const countsByType = useMemo(() => {
    const map = new Map<string, { active: number; draft: number }>();
    for (const entry of entries) {
      const cur = map.get(entry.type) ?? { active: 0, draft: 0 };
      if (entry.status === "active") cur.active++;
      else cur.draft++;
      map.set(entry.type, cur);
    }
    return map;
  }, [entries]);

  const filteredEntries = useMemo(() => {
    const matches = filterMetaobjectEntries(entries, defsByType, {
      q,
      type: typeFilter,
      status: statusFilter,
    });
    if (showSelectedOnly && selectedIds.length > 0) {
      const set = new Set(selectedIds);
      return matches.filter((e) => set.has(e.id));
    }
    return matches;
  }, [entries, defsByType, q, typeFilter, statusFilter, showSelectedOnly, selectedIds]);

  const visibleEntries = filteredEntries.slice(0, limit);
  const allVisibleSelected =
    visibleEntries.length > 0 && visibleEntries.every((entry) => selectedIds.includes(entry.id));

  function toggleAllVisible(checked: boolean) {
    if (checked) {
      setSelectedIds((prev) => Array.from(new Set([...prev, ...visibleEntries.map((e) => e.id)])));
    } else {
      const visible = new Set(visibleEntries.map((e) => e.id));
      setSelectedIds((prev) => {
        const next = prev.filter((id) => !visible.has(id));
        if (next.length === 0) setShowSelectedOnly(false);
        return next;
      });
    }
  }

  function toggleRow(id: string, checked: boolean) {
    setSelectedIds((prev) => {
      const next = checked ? Array.from(new Set([...prev, id])) : prev.filter((x) => x !== id);
      if (next.length === 0) setShowSelectedOnly(false);
      return next;
    });
  }

  async function applySelection(action: "delete" | "active" | "draft") {
    if (busy) return;
    setConfirmDelete(false);
    setPublish(false);
    setBusy(true);
    setFeedback(null);
    setWaiting([]);
    setResults(new Map());
    const pending: typeof waiting = [];
    const failed: string[] = [];
    const unknown: string[] = [];
    const changes = new Map<string, { label: string; outcome: EntryOutcome }>();
    let saved = 0;
    let published = 0;
    try {
      for (const entry of entries.filter(e => selectedIds.includes(e.id))) {
        const name = entryDisplayName(entry, defsByType.get(entry.type)) + " (" + entry.handle + ")";
        const storefront = defsByType.get(entry.type)?.storefrontAccess === true;
        let outcome: EntryOutcome = "unknown";
        const path = `/metaobjects/${encodeURIComponent(entry.id)}`;
        try {
          const res = action === "delete"
            ? await callAdminApi(`${path}?expectedVersion=${entry.version}`, { method: "DELETE" })
            : await callAdminApi(path, { method: "PATCH", body: { expectedVersion: entry.version, status: action } });
          if (res.pending) {
            outcome = "pending";
            pending.push({ name, feedback: { kind: "pending", ...res.pending } });
          }
          else if (res.ok) {
            outcome = "saved";
            saved++;
            if (action === "active" && storefront) published++;
          }
          else if (res.status >= 500) unknown.push(name);
          else { outcome = "failed"; failed.push(name); }
        } catch { unknown.push(name); }
        changes.set(entry.id, { label: entryChangeLabel(action, outcome, storefront), outcome });
      }
      setSelectedIds([]);
      setShowSelectedOnly(false);
      setResults(changes);
      setWaiting(pending);
      const heading = `${saved} ${saved === 1 ? "entry" : "entries"} ${published > 0 && published === saved ? "published" : action === "delete" ? "deleted" : "set " + action}.`;
      setResultTitle(heading.slice(0, -1));
      setFeedback({
        kind: failed.length || unknown.length || pending.length ? "error" : "ok",
        message: [
          !failed.length && !unknown.length && !pending.length ? heading : "",
          pending.map(item => `${item.name} awaits approval.`).join(" "),
          failed.length ? `${failed.join(", ")} could not be ${action === "delete" ? "deleted" : action === "active" ? "made active" : "set to draft"}.` : "",
          unknown.length ? `Unconfirmed for ${unknown.join(", ")}. Check before retrying.` : "",
        ].filter(Boolean).join(" "),
      });
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  const now = new Date();

  return (
    <div className="space-y-4">
      {feedback?.kind === "error" ? (
        <div role="alert" className="flex items-start gap-3 rounded-lg border border-line bg-surface px-4 py-3 text-sm">
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
          <div className="min-w-0 flex-1 break-words">
            <p className="mr-2 inline font-medium">{resultTitle}</p>
            <p className="inline text-[13px] text-muted">{feedback.message}</p>
          </div>
          {waiting.length > 0 && <button type="button" className={BUTTON_SECONDARY}
            onClick={() => document.getElementById("approval-0")?.focus()}>Review</button>}
        </div>
      ) : <GovernedFeedback feedback={feedback} />}
      {waiting.map(({ name, feedback }, i) => (
        <div key={i} tabIndex={-1} id={`approval-${i}`} className="space-y-3 break-words rounded-[var(--radius-md)] border border-line p-4 text-sm [&_a]:text-[13px]">
          <p className="font-medium">{name}</p>
          <GovernedFeedback feedback={feedback} approvalTitle="Needs approval from another person" />
        </div>
      ))}
      <MetricStrip label="Content types" data-testid="metaobjects-summary" items={[
        { label: "Entries in use", value: summary.activeEntries },
        { label: "Shown in the store", value: summary.storefrontEntries },
        { label: "Draft entries", value: summary.draftEntries },
        { label: "Definitions", value: summary.definitionsCount },
      ]} />
      <ConfirmDialog open={publish} onOpenChange={setPublish} title={`Set ${selectedIds.length} active?`}
        description="Entries in use can appear in the store." confirmLabel="Set active" busy={busy} onConfirm={() => void applySelection("active")} />

      {view === "definitions" && <button className={BUTTON_SECONDARY} onClick={() => setView("all")}>All entries</button>}
      {view === "definitions" ? (
        definitions.length === 0 ? (
          <Card>
            <div className="flex flex-col items-center gap-2 py-8 text-center">
              <Layers className="size-8 text-muted" aria-hidden />
              <h2 className="text-sm font-semibold text-fg">No definitions yet</h2>
              <p className="max-w-md text-xs text-muted">
                Create a definition for custom structured content such as size charts, FAQs, or designer profiles.
              </p>
              <Link href="/content/metaobjects?definition=new" className={`${BUTTON_SECONDARY} mt-2`}>
                Add definition
              </Link>
            </div>
          </Card>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            <Link href="/settings/custom-data" className={`${BUTTON_SECONDARY} col-span-full justify-self-start`}>Manage definitions</Link>
            {definitions.map((def) => {
              const counts = countsByType.get(def.type) ?? { active: 0, draft: 0 };
              const total = counts.active + counts.draft;
              return (
                <div key={def.id} className="flex flex-col justify-between gap-3 rounded-[var(--radius-lg)] border border-line bg-surface p-4">
                  <div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setTypeFilter(def.type);
                          setView("all");
                        }}
                        className="text-left text-sm font-semibold text-fg hover:underline"
                      >
                        {def.name}
                      </button>
                      <span className="flex items-center gap-1.5">
                        {def.storefrontAccess ? (
                          <PlainBadge label="Storefront" tone="success" />
                        ) : (
                          <PlainBadge label="Admin only" tone="neutral" />
                        )}
                      </span>
                    </div>
                    <p className="mt-0.5 font-mono text-xs text-muted">{def.type}</p>
                    {def.description && <p className="mt-1.5 text-xs text-muted">{def.description}</p>}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-3 text-xs">
                    <span className="tabular-nums text-muted">
                      {total} {total === 1 ? "entry" : "entries"} ({counts.active} active, {counts.draft} draft)
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setTypeFilter(def.type);
                          setView("all");
                        }}
                        className="font-medium text-fg hover:underline"
                      >
                        View entries
                      </button>
                      <Link href={`/content/metaobjects?definition=${encodeURIComponent(def.id)}`}>Edit</Link>
                      <Link
                        href={`/content/metaobjects/new?type=${encodeURIComponent(def.type)}`}
                        className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-line-strong px-2 py-1 font-medium text-fg hover:bg-hover"
                      >

                        Add entry
                      </Link>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )
      ) : (
        <section className="space-y-4" aria-label="Metaobject entries">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {selectedIds.length > 0 ? (
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-semibold text-fg">{selectedIds.length} selected</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setShowSelectedOnly((v) => !v)}
                  className={BUTTON_SECONDARY}
                >
                  {showSelectedOnly ? "Show all rows" : "Show all selected"}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  data-archway-action="cm.metaobject.update"
                  onClick={() => setPublish(true)}
                  className={BUTTON_SECONDARY}
                >
                  Set active
                </button>
                <button
                  type="button"
                  disabled={busy}
                  data-archway-action="cm.metaobject.update"
                  onClick={() => void applySelection("draft")}
                  className={BUTTON_SECONDARY}
                >
                  Set draft
                </button>
                <button
                  type="button"
                  disabled={busy}
                  data-archway-action="cm.metaobject.delete"
                  onClick={() => setConfirmDelete(true)}
                  className={`${BUTTON_SECONDARY} text-danger`}
                >
                  Delete
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setSelectedIds([]);
                    setShowSelectedOnly(false);
                  }}
                  className="text-muted hover:text-fg"
                >
                  Clear
                </button>
              </div>
            ) : (
              <div className="flex flex-1 flex-wrap items-center gap-2">
                <label className="relative order-last ml-auto min-w-[200px] max-w-64 flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted" aria-hidden />
                  <input
                    type="search"
                    aria-label="Search entries"
                    placeholder="Search entries"
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    className="w-full rounded-[var(--radius-sm)] border border-line bg-surface py-1.5 pl-8 pr-2.5 text-[13px] text-fg"
                  />
                </label>
                <SelectField className="w-auto max-w-full [&_button]:h-8! [&_button]:min-h-8! [&_button]:text-[13px]! [&_button]:font-medium! [&_svg]:size-3!" aria-label="Filter by definition" value={typeFilter} onValueChange={value => {
                  if (value === "manage-definitions") setView("definitions");
                  else setTypeFilter(value);
                }}
                  options={[{ value: "all", label: "All definitions" }, ...definitions.map(d => ({ value: d.type, label: d.name })), { value: "manage-definitions", label: "Manage definitions" }]} />
                <SelectField className="w-auto max-w-full [&_button]:h-8! [&_button]:min-h-8! [&_button]:text-[13px]! [&_button]:font-medium! [&_svg]:size-3!" aria-label="Filter by status" value={statusFilter} onValueChange={setStatusFilter}
                  options={[{ value: "all", label: "All statuses" }, { value: "active", label: "Active" }, { value: "draft", label: "Draft" }]} />
              </div>
            )}
          </div>

          {filteredEntries.length === 0 ? (
            <div className="px-6 py-10 text-center text-sm text-muted">
              {entries.length === 0 ? "No entries yet." : "No entries match your filters."}
            </div>
          ) : (
            <div className="relative min-w-0 max-w-full overflow-x-auto rounded-[var(--radius-lg)] border border-line bg-surface [contain:inline-size]">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-line bg-surface text-xs text-muted">
                    <th className="w-9 px-3 py-2">
                      <SharedCheckbox
                        className={selectedIds.length ? "" : "pointer-fine:opacity-0 hover:opacity-100 focus-visible:opacity-100"}
                        aria-label="Select all visible entries"
                        checked={allVisibleSelected}
                        disabled={busy}
                        onCheckedChange={selectedValue => toggleAllVisible(selectedValue === true)}
                      />
                    </th>
                    <th className="px-3 py-2 font-normal">Name</th>
                    <th className="px-3 py-2 font-normal">Definition</th>

                    <th className="px-3 py-2 font-normal">Status</th>
                    <th className="px-3 py-2 text-right font-normal">Updated</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {visibleEntries.map((entry) => {
                    const def = defsByType.get(entry.type);
                    const name = entryDisplayName(entry, def);
                    const result = results.get(entry.id);
                    const checked = selectedIds.includes(entry.id);
                    return (
                      <tr key={entry.id} className="hover:bg-hover">
                        <td className="px-3 py-2">
                          <SharedCheckbox
                            aria-label={`Select ${name}`}
                            checked={checked}
                            disabled={busy}
                            onCheckedChange={selectedValue => toggleRow(entry.id, selectedValue === true)}
                          />
                        </td>
                        <td className="w-[48%] px-3 py-2.5 text-fg">
                          <Link title={entry.handle} href={`/content/metaobjects/${entry.id}`} className="hover:underline">
                            {name}
                          </Link>
                          <div className="text-xs font-normal text-muted">{entry.handle}</div>
                        </td>
                        <td className="w-1/5 px-3 py-2">{def?.name ?? entry.type}</td>

                        <td className="px-3 py-2">
                          <PlainBadge
                            label={result?.label ?? (entry.status === "active" ? "Active" : "Draft")}
                            tone={result?.outcome === "failed" ? "critical" : result?.outcome === "pending" || result?.outcome === "unknown" ? "warning" :
                              result?.outcome === "saved" ? result.label === "Set draft" ? "neutral" : "success" : entry.status === "active" ? "success" : "neutral"}
                          />
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-right">
                          {relativeDate(entry.updatedAt, now, timeZone)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <div className="flex items-center justify-between border-t border-line px-4 py-3 text-[13px] text-muted">
                {visibleEntries.length} of {filteredEntries.length} entries
                {visibleEntries.length < filteredEntries.length && <button className={BUTTON_SECONDARY} onClick={() => setLimit(n => n + 20)}>Show more</button>}
              </div>
            </div>
          )}
        </section>
      )}

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${selectedIds.length} ${selectedIds.length === 1 ? "entry" : "entries"}?`}
        description="This permanently removes the selected entries."
        confirmLabel="Delete"
        danger
        busy={busy}
        onConfirm={() => void applySelection("delete")}
      />
    </div>
  );
}
