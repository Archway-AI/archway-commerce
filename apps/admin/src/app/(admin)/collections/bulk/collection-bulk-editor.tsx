"use client";

import { ChevronDown } from "lucide-react";
import { Popover, PopoverTrigger, PopoverContent } from "@archwayai/ui/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";

import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { Checkbox, SelectField } from "@archwayai/ui/ui";
import { collectionRowPatch, type CollectionBulkRow } from "../../../../lib/resource-bulk.ts";

const SORT_OPTIONS = [
  { value: "manual", label: "Manual" },
  { value: "best_selling", label: "Best selling" },
  { value: "title", label: "Title" },
  { value: "price", label: "Price" },
  { value: "created", label: "Created" },
] as const;

export function CollectionBulkEditor({ initialRows }: { initialRows: readonly CollectionBulkRow[] }) {
  const router = useRouter();
  const [base, setBase] = useState<CollectionBulkRow[]>([...initialRows]);
  const [rows, setRows] = useState<CollectionBulkRow[]>([...initialRows]);
  const [past, setPast] = useState<CollectionBulkRow[][]>([]);
  const [future, setFuture] = useState<CollectionBulkRow[][]>([]);
  const [columns, setColumns] = useState({ sortOrder: false, seoTitle: false, seoDescription: true });
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  const [waiting, setWaiting] = useState<Record<string, Extract<ActionFeedback, { kind: "pending" }>>>({});
  const patches = useMemo(
    () =>
      rows.flatMap((row) => {
        const orig = base.find((b) => b.id === row.id);
        if (!orig) return [];
        const patch = collectionRowPatch(orig, row);
        return patch ? [{ id: row.id, title: row.title, patch }] : [];
      }),
    [base, rows],
  );
  const dirty = patches.length > 0;

  function updateCell<K extends keyof CollectionBulkRow>(id: string, key: K, value: CollectionBulkRow[K]) {
    setPast((p) => [...p.slice(-40), rows]);
    setFuture([]);
    setRows((cur) => cur.map((r) => (r.id === id ? { ...r, [key]: value } : r)));
  }

  function undo() {
    if (past.length === 0) return;
    const prev = past[past.length - 1]!;
    setPast((p) => p.slice(0, -1));
    setFuture((f) => [rows, ...f]);
    setRows(prev);
  }

  function redo() {
    if (future.length === 0) return;
    const next = future[0]!;
    setFuture((f) => f.slice(1));
    setPast((p) => [...p, rows]);
    setRows(next);
  }

  function discard() {
    setRows(base);
    setPast([]);
    setFuture([]);
    setFeedback(null);
  }

  async function save() {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    let savedCount = 0;
    const failed: string[] = [];
    const nextBase = [...base];
    try {
      for (const item of patches) {
        const res = await callAdminApi<{ version?: number }>(`/collections/${encodeURIComponent(item.id)}`, {
          method: "PATCH",
          body: item.patch,
        }).catch(() => null);
        if (!res) {
          failed.push(`${item.title} could not be confirmed. Check the collection before retrying.`);
        } else if (res.pending) {
          const approval = res.pending;
          setWaiting(current => ({ ...current, [item.id]: { kind: "pending", ...approval } }));
          const index = rows.findIndex(row => row.id === item.id);
          nextBase[index] = rows[index]!;
        } else if (res.ok && res.data?.version !== undefined) {
          savedCount++;
          const idx = nextBase.findIndex((b) => b.id === item.id);
          const updated = rows.find((r) => r.id === item.id);
          if (idx >= 0 && updated) {
            nextBase[idx] = { ...updated, version: res.data.version };
          }
        } else {
          failed.push(`${item.title}: ${res.error ?? "Save not confirmed. Check the collection before retrying."}`);
        }
      }
      setBase(nextBase);
      setRows(rows.map((row, index) => ({ ...row, version: nextBase[index]!.version })));
      setPast([]);
      setFuture([]);
      if (failed.length > 0) {
        setFeedback({ kind: "error", message: `Saved ${savedCount}; errors: ${failed.join("; ")}` });
      } else {
        setFeedback({ kind: "ok", message: `Saved ${savedCount} ${savedCount === 1 ? "collection" : "collections"}.` });
      }
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <SaveBar
        dirty={dirty}
        alwaysVisible
        secondary={
        <div className="flex items-center gap-2 max-sm:gap-1 max-sm:[&>button]:px-1.5!">
          <button type="button" onClick={undo} disabled={busy || past.length === 0} aria-label="Undo" className={BUTTON_SECONDARY}>
            Undo
          </button>
          <button type="button" onClick={redo} disabled={busy || future.length === 0} aria-label="Redo" className={BUTTON_SECONDARY}>
            Redo
          </button>
          <Popover>
            <PopoverTrigger asChild>
              <button type="button" className={BUTTON_SECONDARY}>Columns <ChevronDown className="size-4" aria-hidden /></button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-52 space-y-2 p-3">
            {([["sortOrder", "Sort order"], ["seoTitle", "SEO title"], ["seoDescription", "SEO description"]] as const).map(([key, label]) =>
              <label key={key} className="flex items-center gap-2">
                <Checkbox checked={columns[key]} disabled={(columns[key] && dirty) || busy}
                  onCheckedChange={() => setColumns(old => ({ ...old, [key]: !old[key] }))} />
                {label}
              </label>)}
            {dirty && <p className="text-xs text-muted">Save or discard changes before hiding columns.</p>}
            </PopoverContent>
          </Popover>
        </div>
        }
        saving={busy}
        onSave={() => void save()}
        onDiscard={discard}
        action="cm.collection.update"
      />
      {dirty && <p className="text-[13px] text-muted">
        <span className="mr-2 text-sm font-medium text-fg">{patches.length} {patches.length === 1 ? "collection" : "collections"} modified</span>
        Editing {rows.length} {rows.length === 1 ? "collection" : "collections"}.
      </p>}
      <GovernedFeedback feedback={feedback} />

      {Object.entries(waiting).map(([id, approval]) => (
        <div key={id}>{rows.find(row => row.id === id)?.title}<GovernedFeedback feedback={approval} /></div>
      ))}
      {rows.length === 0 ? (
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-8 text-center text-sm text-muted">
          No collections selected for bulk editing.{" "}
          <Link href="/collections" className="font-medium text-fg underline underline-offset-4">
            Back to collections
          </Link>
        </div>
      ) : (
        <div className="relative min-w-0 max-w-full overflow-x-auto rounded-[var(--radius-lg)] border border-line bg-surface [contain:inline-size]">
          <p className="sticky left-0 border-b border-line px-3 py-2 text-[13px] text-muted md:hidden">Scroll sideways to see all columns.</p>
          <table className="w-full min-w-[44rem] table-fixed border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-line text-xs text-muted">
                <th className="px-3 py-2 font-medium">Collection</th>
                <th className="px-3 py-2 font-medium">Title</th>
                <th className="px-3 py-2 font-medium">Web address</th>
                <th hidden={!columns.sortOrder} className="px-3 py-2 font-medium">Sort order</th>
                <th hidden={!columns.seoTitle} className="px-3 py-2 font-medium">SEO title</th>
                <th hidden={!columns.seoDescription} className="px-3 py-2 font-medium">Description</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r) => (
                <tr key={r.id} className="hover:bg-hover/40">
                  <th scope="row" className="px-3 py-2 text-left font-medium">{base.find(item => item.id === r.id)?.title}</th>
                  <td className="px-2 py-2">
                    <input disabled={busy || Boolean(waiting[r.id])} aria-label={`Title for ${r.handle}`} value={r.title} onChange={(e) => updateCell(r.id, "title", e.target.value)} className="w-full max-w-48 rounded border border-line-strong bg-transparent px-2 py-1 font-medium hover:border-line focus:border-line-strong focus:bg-bg" />
                  </td>
                  <td className="px-2 py-2">
                    <input disabled={busy || Boolean(waiting[r.id])} aria-label={`Handle for ${r.title}`} value={r.handle} onChange={(e) => updateCell(r.id, "handle", e.target.value)} className="w-full max-w-48 rounded border border-line-strong bg-transparent px-2 py-1 font-sans text-xs hover:border-line focus:border-line-strong focus:bg-bg" />
                  </td>
                  <td hidden={!columns.sortOrder} className="px-2 py-2">
                    <SelectField disabled={busy || Boolean(waiting[r.id])} aria-label={`Sort order for ${r.title}`} value={r.sortOrder}
                      onValueChange={value => updateCell(r.id, "sortOrder", value)} options={[...SORT_OPTIONS]} />
                  </td>
                  <td hidden={!columns.seoTitle} className="px-2 py-2">
                    <input disabled={busy || Boolean(waiting[r.id])} aria-label={`SEO title for ${r.title}`} value={r.seoTitle} onChange={(e) => updateCell(r.id, "seoTitle", e.target.value)} className="w-full max-w-48 rounded border border-line-strong bg-transparent px-2 py-1.5 hover:border-line focus:border-line-strong focus:bg-bg" />
                  </td>
                  <td hidden={!columns.seoDescription} className="px-2 py-2">
                    <input disabled={busy || Boolean(waiting[r.id])} aria-label={`SEO description for ${r.title}`} value={r.seoDescription} onChange={(e) => updateCell(r.id, "seoDescription", e.target.value)} className="w-full max-w-48 rounded border border-line-strong bg-transparent px-2 py-1.5 hover:border-line focus:border-line-strong focus:bg-bg" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="border-t border-line px-3 py-3 text-[13px] text-muted">{rows.length} of {rows.length} {rows.length === 1 ? "collection" : "collections"}</p>
        </div>
      )}
    </div>
  );
}
