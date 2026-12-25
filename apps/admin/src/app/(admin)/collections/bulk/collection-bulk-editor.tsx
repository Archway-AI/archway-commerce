"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { Redo2, Undo2 } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";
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
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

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
        });
        if (res.ok) {
          savedCount++;
          const idx = nextBase.findIndex((b) => b.id === item.id);
          const updated = rows.find((r) => r.id === item.id);
          if (idx >= 0 && updated) {
            nextBase[idx] = { ...updated, version: res.data?.version ?? nextBase[idx]!.version + 1 };
          }
        } else {
          failed.push(`${item.title}: ${res.error ?? "failed"}`);
        }
      }
      setBase(nextBase);
      setRows((cur) => cur.map((r) => nextBase.find((b) => b.id === r.id) ?? r));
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
        saving={busy}
        onSave={() => void save()}
        onDiscard={discard}
        note={`${patches.length} ${patches.length === 1 ? "collection" : "collections"} modified`}
        action="cm.collection.update"
      />
      <GovernedFeedback feedback={feedback} />

      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted">
          Editing {rows.length} {rows.length === 1 ? "collection" : "collections"}.
        </p>
        <div className="flex items-center gap-2">
          <button type="button" onClick={undo} disabled={past.length === 0} aria-label="Undo" className={BUTTON_SECONDARY}>
            <Undo2 className="size-3.5" aria-hidden />
          </button>
          <button type="button" onClick={redo} disabled={future.length === 0} aria-label="Redo" className={BUTTON_SECONDARY}>
            <Redo2 className="size-3.5" aria-hidden />
          </button>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-8 text-center text-sm text-muted">
          No collections selected for bulk editing.{" "}
          <Link href="/collections" className="font-medium text-fg underline underline-offset-4">
            Back to collections
          </Link>
        </div>
      ) : (
        <div className="relative min-w-0 max-w-full overflow-x-auto rounded-[var(--radius-lg)] border border-line bg-surface [contain:inline-size]">
          <table className="w-full min-w-[44rem] border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-line bg-surface-strong text-xs text-muted">
                <th className="px-3 py-2 font-medium">Title</th>
                <th className="px-3 py-2 font-medium">Handle</th>
                <th className="px-3 py-2 font-medium">Sort order</th>
                <th className="px-3 py-2 font-medium">SEO title</th>
                <th className="px-3 py-2 font-medium">SEO description</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r) => (
                <tr key={r.id} className="hover:bg-hover/40">
                  <td className="px-2 py-1">
                    <input aria-label={`Title for ${r.handle}`} value={r.title} onChange={(e) => updateCell(r.id, "title", e.target.value)} className="w-full rounded border border-transparent bg-transparent px-2 py-1 font-medium hover:border-line focus:border-line-strong focus:bg-bg" />
                  </td>
                  <td className="px-2 py-1">
                    <input aria-label={`Handle for ${r.title}`} value={r.handle} onChange={(e) => updateCell(r.id, "handle", e.target.value)} className="w-full rounded border border-transparent bg-transparent px-2 py-1 font-mono text-xs hover:border-line focus:border-line-strong focus:bg-bg" />
                  </td>
                  <td className="px-2 py-1">
                    <NativeSelect aria-label={`Sort order for ${r.title}`} value={r.sortOrder} onChange={(e) => updateCell(r.id, "sortOrder", e.target.value)} className="w-full rounded border border-line-strong bg-bg px-2 py-1 text-xs text-fg">
                      {SORT_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                    </NativeSelect>
                  </td>
                  <td className="px-2 py-1">
                    <input aria-label={`SEO title for ${r.title}`} value={r.seoTitle} onChange={(e) => updateCell(r.id, "seoTitle", e.target.value)} className="w-full rounded border border-transparent bg-transparent px-2 py-1 hover:border-line focus:border-line-strong focus:bg-bg" />
                  </td>
                  <td className="px-2 py-1">
                    <input aria-label={`SEO description for ${r.title}`} value={r.seoDescription} onChange={(e) => updateCell(r.id, "seoDescription", e.target.value)} className="w-full rounded border border-transparent bg-transparent px-2 py-1 hover:border-line focus:border-line-strong focus:bg-bg" />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
