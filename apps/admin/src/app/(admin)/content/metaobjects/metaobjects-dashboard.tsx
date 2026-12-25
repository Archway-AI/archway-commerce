"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { Layers, Plus, Search } from "lucide-react";
import { PlainBadge } from "../../../../components/badges.tsx";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { Card } from "../../../../components/ui.tsx";
import { ConfirmDialog } from "../../../../components/ui/dialog.tsx";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";
import type { MetaobjectDefinitionView } from "../../../../lib/custom-data.ts";
import {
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

  const allVisibleSelected =
    filteredEntries.length > 0 && filteredEntries.every((entry) => selectedIds.includes(entry.id));

  function toggleAllVisible(checked: boolean) {
    if (checked) {
      setSelectedIds((prev) => Array.from(new Set([...prev, ...filteredEntries.map((e) => e.id)])));
    } else {
      const visible = new Set(filteredEntries.map((e) => e.id));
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

  async function runBulkDelete() {
    setConfirmDelete(false);
    setBusy(true);
    setFeedback(null);
    const chosen = entries.filter((e) => selectedIds.includes(e.id));
    let deleted = 0;
    let pending = 0;
    const failed: string[] = [];
    try {
      for (const entry of chosen) {
        const res = await callAdminApi(`/metaobjects/${encodeURIComponent(entry.id)}?expectedVersion=${entry.version}`, {
          method: "DELETE",
        });
        if (res.pending) pending++;
        else if (res.ok) deleted++;
        else failed.push(entry.handle);
      }
      setSelectedIds([]);
      setShowSelectedOnly(false);
      if (failed.length > 0) {
        setFeedback({ kind: "error", message: `Deleted ${deleted}; failed on ${failed.join(", ")}.` });
      } else if (pending > 0) {
        setFeedback({ kind: "error", message: `${pending} deletion(s) require owner approval.` });
      } else {
        setFeedback({ kind: "ok", message: `Deleted ${deleted} ${deleted === 1 ? "entry" : "entries"}.` });
      }
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function runBulkStatus(nextStatus: "active" | "draft") {
    setBusy(true);
    setFeedback(null);
    const chosen = entries.filter((e) => selectedIds.includes(e.id));
    let updated = 0;
    const failed: string[] = [];
    try {
      for (const entry of chosen) {
        const res = await callAdminApi(`/metaobjects/${encodeURIComponent(entry.id)}`, {
          method: "PATCH",
          body: { expectedVersion: entry.version, status: nextStatus },
        });
        if (res.ok) updated++;
        else failed.push(entry.handle);
      }
      setSelectedIds([]);
      setShowSelectedOnly(false);
      if (failed.length > 0) {
        setFeedback({ kind: "error", message: `Updated ${updated}; failed on ${failed.join(", ")}.` });
      } else {
        setFeedback({
          kind: "ok",
          message: `Set ${updated} ${updated === 1 ? "entry" : "entries"} to ${nextStatus}.`,
        });
      }
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  const now = new Date();

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4" data-testid="metaobjects-summary">
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
          <div className="text-xs text-muted">Active entries</div>
          <div className="mt-1 text-lg font-semibold tabular-nums text-fg">{summary.activeEntries}</div>
        </div>
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
          <div className="text-xs text-muted">Available on storefront</div>
          <div className="mt-1 text-lg font-semibold tabular-nums text-fg">{summary.storefrontEntries}</div>
        </div>
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
          <div className="text-xs text-muted">Draft entries</div>
          <div className="mt-1 text-lg font-semibold tabular-nums text-fg">{summary.draftEntries}</div>
        </div>
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-3">
          <div className="text-xs text-muted">Definitions</div>
          <div className="mt-1 text-lg font-semibold tabular-nums text-fg">{summary.definitionsCount}</div>
        </div>
      </div>

      <GovernedFeedback feedback={feedback} />

      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2">
        <div role="tablist" aria-label="Metaobjects views" className="flex items-center gap-1">
          <button
            type="button"
            role="tab"
            aria-selected={view === "definitions"}
            onClick={() => setView("definitions")}
            className={`rounded-[var(--radius-sm)] px-3 py-1.5 text-xs font-medium ${view === "definitions" ? "bg-surface-strong text-fg" : "text-muted hover:bg-hover"}`}
          >
            Definitions ({definitions.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === "all"}
            onClick={() => setView("all")}
            className={`rounded-[var(--radius-sm)] px-3 py-1.5 text-xs font-medium ${view === "all" ? "bg-surface-strong text-fg" : "text-muted hover:bg-hover"}`}
          >
            View all entries ({entries.length})
          </button>
        </div>
      </div>

      {view === "definitions" ? (
        definitions.length === 0 ? (
          <Card>
            <div className="flex flex-col items-center gap-2 py-8 text-center">
              <Layers className="size-8 text-muted" aria-hidden />
              <h2 className="text-sm font-semibold text-fg">No metaobject definitions yet</h2>
              <p className="max-w-md text-xs text-muted">
                Create a definition for custom structured content such as size charts, FAQs, or designer profiles.
              </p>
              <Link href="/settings/custom-data/metaobjects/new" className={`${BUTTON_SECONDARY} mt-2`}>
                Add definition
              </Link>
            </div>
          </Card>
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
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
                      <Link
                        href={`/content/metaobjects/new?type=${encodeURIComponent(def.type)}`}
                        className="inline-flex items-center gap-1 rounded-[var(--radius-sm)] border border-line-strong px-2 py-1 font-medium text-fg hover:bg-hover"
                      >
                        <Plus className="size-3" aria-hidden />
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
        <section className="rounded-[var(--radius-lg)] border border-line bg-surface" aria-label="Metaobject entries">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2">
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
                  onClick={() => void runBulkStatus("active")}
                  className={BUTTON_SECONDARY}
                >
                  Set active
                </button>
                <button
                  type="button"
                  disabled={busy}
                  data-archway-action="cm.metaobject.update"
                  onClick={() => void runBulkStatus("draft")}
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
                <label className="relative min-w-[200px] flex-1">
                  <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted" aria-hidden />
                  <input
                    type="search"
                    aria-label="Search metaobject entries"
                    placeholder="Search display name, handle, or field values"
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg py-1 pl-8 pr-2.5 text-xs text-fg"
                  />
                </label>
                <NativeSelect
                  aria-label="Filter by definition"
                  value={typeFilter}
                  onChange={(e) => setTypeFilter(e.target.value)}
                  className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 py-1 text-xs text-fg"
                >
                  <option value="all">All definitions</option>
                  {definitions.map((d) => (
                    <option key={d.type} value={d.type}>
                      {d.name}
                    </option>
                  ))}
                </NativeSelect>
                <NativeSelect
                  aria-label="Filter by status"
                  value={statusFilter}
                  onChange={(e) => setStatusFilter(e.target.value)}
                  className="rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 py-1 text-xs text-fg"
                >
                  <option value="all">All statuses</option>
                  <option value="active">Active</option>
                  <option value="draft">Draft</option>
                </NativeSelect>
              </div>
            )}
          </div>

          {filteredEntries.length === 0 ? (
            <div className="px-6 py-10 text-center text-sm text-muted">
              {entries.length === 0 ? "No metaobject entries yet." : "No entries match your filters."}
            </div>
          ) : (
            <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
              <table className="w-full text-left text-[13px]">
                <thead>
                  <tr className="border-b border-line bg-surface-strong text-xs text-muted">
                    <th className="w-9 px-3 py-2">
                      <input
                        type="checkbox"
                        aria-label="Select all visible entries"
                        checked={allVisibleSelected}
                        disabled={busy}
                        onChange={(e) => toggleAllVisible(e.target.checked)}
                      />
                    </th>
                    <th className="px-3 py-2 font-medium">Display name</th>
                    <th className="px-3 py-2 font-medium">Definition</th>
                    <th className="px-3 py-2 font-medium">Handle</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Updated</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {filteredEntries.map((entry) => {
                    const def = defsByType.get(entry.type);
                    const name = entryDisplayName(entry, def);
                    const checked = selectedIds.includes(entry.id);
                    return (
                      <tr key={entry.id} className="hover:bg-hover">
                        <td className="px-3 py-2">
                          <input
                            type="checkbox"
                            aria-label={`Select ${name}`}
                            checked={checked}
                            disabled={busy}
                            onChange={(e) => toggleRow(entry.id, e.target.checked)}
                          />
                        </td>
                        <td className="px-3 py-2 font-medium text-fg">
                          <Link href={`/content/metaobjects/${entry.id}`} className="hover:underline">
                            {name}
                          </Link>
                        </td>
                        <td className="px-3 py-2 text-xs text-muted">{def?.name ?? entry.type}</td>
                        <td className="px-3 py-2 font-mono text-xs text-muted">{entry.handle}</td>
                        <td className="px-3 py-2">
                          <PlainBadge
                            label={entry.status === "active" ? "Active" : "Draft"}
                            tone={entry.status === "active" ? "success" : "neutral"}
                          />
                        </td>
                        <td className="whitespace-nowrap px-3 py-2 text-xs text-muted">
                          {relativeDate(entry.updatedAt, now, timeZone)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Delete ${selectedIds.length} ${selectedIds.length === 1 ? "entry" : "entries"}?`}
        description="This permanently removes the selected metaobject entries."
        confirmLabel="Delete"
        danger
        busy={busy}
        onConfirm={() => void runBulkDelete()}
      />
    </div>
  );
}
