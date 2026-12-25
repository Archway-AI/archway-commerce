"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { Columns3, Redo2, Search, Undo2 } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { customerRowPatch, type CustomerBulkRow } from "../../../../lib/resource-bulk.ts";

type ColKey = "firstName" | "lastName" | "email" | "phone" | "tags" | "taxExempt" | "note";

const COLUMNS: readonly { key: ColKey; label: string; group: string; defaultOn: boolean }[] = [
  { key: "firstName", label: "First name", group: "Identity", defaultOn: true },
  { key: "lastName", label: "Last name", group: "Identity", defaultOn: true },
  { key: "email", label: "Email", group: "Contact", defaultOn: true },
  { key: "phone", label: "Phone", group: "Contact", defaultOn: true },
  { key: "tags", label: "Tags", group: "Organization", defaultOn: true },
  { key: "taxExempt", label: "Tax exempt", group: "Tax", defaultOn: true },
  { key: "note", label: "Note", group: "Organization", defaultOn: false },
];

export function CustomerBulkEditor({ initialRows }: { initialRows: readonly CustomerBulkRow[] }) {
  const router = useRouter();
  const [base, setBase] = useState<CustomerBulkRow[]>([...initialRows]);
  const [rows, setRows] = useState<CustomerBulkRow[]>([...initialRows]);
  const [past, setPast] = useState<CustomerBulkRow[][]>([]);
  const [future, setFuture] = useState<CustomerBulkRow[][]>([]);
  const [cols, setCols] = useState<ColKey[]>(() => COLUMNS.filter((c) => c.defaultOn).map((c) => c.key));
  const [colMenuOpen, setColMenuOpen] = useState(false);
  const [colSearch, setColSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  const patches = useMemo(
    () =>
      rows.flatMap((row) => {
        const orig = base.find((b) => b.id === row.id);
        if (!orig) return [];
        const patch = customerRowPatch(orig, row);
        return patch ? [{ id: row.id, email: row.email, patch }] : [];
      }),
    [base, rows],
  );
  const dirty = patches.length > 0;

  function updateCell<K extends ColKey>(id: string, key: K, value: CustomerBulkRow[K]) {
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
        const res = await callAdminApi<{ version?: number }>(`/customers/${encodeURIComponent(item.id)}`, {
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
          failed.push(`${item.email}: ${res.error ?? "failed"}`);
        }
      }
      setBase(nextBase);
      setRows((cur) => cur.map((r) => nextBase.find((b) => b.id === r.id) ?? r));
      setPast([]);
      setFuture([]);
      if (failed.length > 0) {
        setFeedback({ kind: "error", message: `Saved ${savedCount}; errors: ${failed.join("; ")}` });
      } else {
        setFeedback({ kind: "ok", message: `Saved ${savedCount} ${savedCount === 1 ? "customer" : "customers"}.` });
      }
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  const filteredCols = COLUMNS.filter(
    (c) => !colSearch.trim() || c.label.toLowerCase().includes(colSearch.toLowerCase()) || c.group.toLowerCase().includes(colSearch.toLowerCase()),
  );

  return (
    <div className="space-y-3">
      <SaveBar
        dirty={dirty}
        saving={busy}
        onSave={() => void save()}
        onDiscard={discard}
        note={`${patches.length} ${patches.length === 1 ? "customer" : "customers"} modified`}
        action="cm.customer.update"
      />
      <GovernedFeedback feedback={feedback} />

      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted">
          Editing {rows.length} {rows.length === 1 ? "customer" : "customers"}.
        </p>
        <div className="relative flex items-center gap-2">
          <button type="button" onClick={undo} disabled={past.length === 0} aria-label="Undo" className={BUTTON_SECONDARY}>
            <Undo2 className="size-3.5" aria-hidden />
          </button>
          <button type="button" onClick={redo} disabled={future.length === 0} aria-label="Redo" className={BUTTON_SECONDARY}>
            <Redo2 className="size-3.5" aria-hidden />
          </button>
          <button type="button" onClick={() => setColMenuOpen((v) => !v)} className={BUTTON_SECONDARY}>
            <Columns3 className="mr-1.5 size-3.5" aria-hidden />
            Columns ({cols.length})
          </button>
          {colMenuOpen && (
            <div className="absolute right-0 top-10 z-20 w-60 rounded-[var(--radius-lg)] border border-line-strong bg-surface p-3 text-xs shadow-lg">
              <label className="relative mb-2 block">
                <Search className="pointer-events-none absolute left-2 top-2 size-3.5 text-muted" aria-hidden />
                <input
                  type="search"
                  placeholder="Search columns"
                  value={colSearch}
                  onChange={(e) => setColSearch(e.target.value)}
                  className="w-full rounded border border-line-strong bg-bg py-1 pl-7 pr-2 text-xs text-fg"
                />
              </label>
              <ul className="space-y-1.5">
                {filteredCols.map((c) => (
                  <li key={c.key}>
                    <label className="flex cursor-pointer items-center gap-2 text-fg">
                      <input
                        type="checkbox"
                        checked={cols.includes(c.key)}
                        onChange={(e) =>
                          setCols((prev) =>
                            e.target.checked ? Array.from(new Set([...prev, c.key])) : prev.filter((k) => k !== c.key),
                          )
                        }
                      />
                      <span>{c.label}</span>
                      <span className="ml-auto text-[10px] text-muted">{c.group}</span>
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="rounded-[var(--radius-lg)] border border-line bg-surface p-8 text-center text-sm text-muted">
          No customers selected for bulk editing.{" "}
          <Link href="/customers" className="font-medium text-fg underline underline-offset-4">
            Back to customers
          </Link>
        </div>
      ) : (
        <div className="relative min-w-0 max-w-full overflow-x-auto rounded-[var(--radius-lg)] border border-line bg-surface [contain:inline-size]">
          <table className="w-full min-w-[44rem] border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-line bg-surface-strong text-xs text-muted">
                <th className="px-3 py-2 font-medium">Customer</th>
                {COLUMNS.filter((c) => cols.includes(c.key)).map((c) => (
                  <th key={c.key} className="px-3 py-2 font-medium">{c.label}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r) => (
                <tr key={r.id} className="hover:bg-hover/40">
                  <td className="whitespace-nowrap px-3 py-1.5 font-medium text-fg">
                    <Link href={`/customers/${r.id}`} className="hover:underline">
                      {[r.firstName, r.lastName].filter(Boolean).join(" ") || r.email}
                    </Link>
                  </td>
                  {cols.includes("firstName") && (
                    <td className="px-2 py-1">
                      <input aria-label={`First name for ${r.email}`} value={r.firstName} onChange={(e) => updateCell(r.id, "firstName", e.target.value)} className="w-full rounded border border-transparent bg-transparent px-2 py-1 hover:border-line focus:border-line-strong focus:bg-bg" />
                    </td>
                  )}
                  {cols.includes("lastName") && (
                    <td className="px-2 py-1">
                      <input aria-label={`Last name for ${r.email}`} value={r.lastName} onChange={(e) => updateCell(r.id, "lastName", e.target.value)} className="w-full rounded border border-transparent bg-transparent px-2 py-1 hover:border-line focus:border-line-strong focus:bg-bg" />
                    </td>
                  )}
                  {cols.includes("email") && (
                    <td className="px-2 py-1">
                      <input aria-label={`Email for ${r.email}`} type="email" value={r.email} onChange={(e) => updateCell(r.id, "email", e.target.value)} className="w-full rounded border border-transparent bg-transparent px-2 py-1 hover:border-line focus:border-line-strong focus:bg-bg" />
                    </td>
                  )}
                  {cols.includes("phone") && (
                    <td className="px-2 py-1">
                      <input aria-label={`Phone for ${r.email}`} value={r.phone} onChange={(e) => updateCell(r.id, "phone", e.target.value)} className="w-full rounded border border-transparent bg-transparent px-2 py-1 hover:border-line focus:border-line-strong focus:bg-bg" />
                    </td>
                  )}
                  {cols.includes("tags") && (
                    <td className="px-2 py-1">
                      <input aria-label={`Tags for ${r.email}`} value={r.tags} onChange={(e) => updateCell(r.id, "tags", e.target.value)} placeholder="vip, wholesale" className="w-full rounded border border-transparent bg-transparent px-2 py-1 hover:border-line focus:border-line-strong focus:bg-bg" />
                    </td>
                  )}
                  {cols.includes("taxExempt") && (
                    <td className="px-3 py-1 text-center">
                      <input aria-label={`Tax exempt for ${r.email}`} type="checkbox" checked={r.taxExempt} onChange={(e) => updateCell(r.id, "taxExempt", e.target.checked)} className="size-4" />
                    </td>
                  )}
                  {cols.includes("note") && (
                    <td className="px-2 py-1">
                      <input aria-label={`Note for ${r.email}`} value={r.note} onChange={(e) => updateCell(r.id, "note", e.target.value)} className="w-full rounded border border-transparent bg-transparent px-2 py-1 hover:border-line focus:border-line-strong focus:bg-bg" />
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
