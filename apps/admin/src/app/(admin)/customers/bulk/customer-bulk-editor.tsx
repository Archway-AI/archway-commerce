"use client";

import { Checkbox as SharedCheckbox } from "@archwayai/ui/ui";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChangeList } from "../../../../components/change-list.tsx";
import { useMemo, useRef, useState } from "react";
import { Disclosure } from "@archwayai/ui/ui";
import { ChevronDown, Search, TriangleAlert } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { BUTTON_SECONDARY } from "../../../../components/page.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { customerBulkRow, type RawCustomerDetail, customerRowPatch, type CustomerBulkRow } from "../../../../lib/resource-bulk.ts";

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

  const sending = useRef(false);
  const [held, setHeld] = useState<Record<string, string>>({});
  const [conflicts, setConflicts] = useState<Record<string, CustomerBulkRow | null>>({});
  const [unselected, setUnselected] = useState<string[]>([]);
  const resolving = Object.keys(conflicts).length > 0;
  const patches = useMemo(
    () =>
      rows.flatMap((row) => {
        const orig = base.find((b) => b.id === row.id);
        if (!orig) return [];
        const patch = customerRowPatch(orig, row);
        return patch ? [{ id: row.id, email: orig.email, patch, orig, row }] : [];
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
    const restored = base.map(row => conflicts[row.id] ?? row);
    setRows(restored);
    setBase(restored);
    setHeld(current => ({
      ...current,
      ...Object.fromEntries(restored.filter(row => conflicts[row.id] === null).map(row => [row.id, `Reload the page to edit ${row.email}.`])),
    }));
    setConflicts({});
    setUnselected([]);
    setPast([]);
    setFuture([]);
    setFeedback(null);
  }

  async function reload(id: string) {
    let latest: CustomerBulkRow | null = null;
    try {
      const res = await callAdminApi<RawCustomerDetail>(`/customers/${encodeURIComponent(id)}`);
      if (res.ok && res.data?.id === id && res.data.version !== base.find(row => row.id === id)?.version) {
        latest = customerBulkRow(res.data);
      }
    } catch {
      // A failed read must keep the stale version out of the next save.
    }
    setUnselected(current => current.filter(key => key !== id));
    setConflicts(current => ({ ...current, [id]: latest }));
  }

  function resolve(latest: CustomerBulkRow, edits: Partial<CustomerBulkRow>) {
    const { id } = latest;
    setBase(current => current.map(row => row.id === id ? latest : row));
    setRows(current => current.map(row => row.id === id ? { ...latest, ...edits } : row));
    setConflicts(current => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setPast([]);
    setFuture([]);
  }

  async function save() {
    if (sending.current || resolving || !dirty) return;
    sending.current = true;
    setBusy(true);
    setFeedback(null);
    const saved = new Map<string, CustomerBulkRow>();
    const pending: Record<string, string> = {};
    const failed: string[] = [];
    try {
      for (const { id, email, row, patch } of patches) {
        try {
          const res = await callAdminApi<{ version?: number }>(`/customers/${encodeURIComponent(id)}`, {
            method: "PATCH", body: patch,
          });
          if (res.pending) pending[id] = `${email} is waiting for approval.`;
          else if (res.status === 409) await reload(id);
          else if (!res.ok) failed.push(`${email} — ${res.error ?? "Could not save"}`);
          else if (typeof res.data?.version === "number") saved.set(id, { ...row, version: res.data.version });
          else pending[id] = `Reload to verify the change to ${email}.`;
        } catch {
          failed.push(`${email} — No reply. Check the customer before retrying.`);
        }
      }
      const advance = (row: CustomerBulkRow) => saved.get(row.id) ?? (pending[row.id] ? rows.find(r => r.id === row.id)! : row);
      setHeld(current => ({ ...current, ...pending }));
      setBase(base.map(advance));
      setRows(rows.map(advance));
      setPast([]);
      setFuture([]);
      const count = `Saved ${saved.size} ${saved.size === 1 ? "customer" : "customers"}.`;
      if (failed.length) setFeedback({ kind: "error", message: [count, ...failed].join(" ") });
      else if (saved.size) setFeedback({ kind: "ok", message: count });
      router.refresh();
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const changes = patches.flatMap(({ orig, patch }) => COLUMNS.flatMap(({ key, label }) => {
    if (!(key in patch)) return [];
    const display = (v: unknown) => typeof v === "boolean" ? (v ? "Yes" : "No") : Array.isArray(v) ? v.join(", ") : String(v ?? "");
    return [{ record: orig.email, field: label, before: display(orig[key]), after: display(patch[key]) }];
  }));

  const filteredCols = COLUMNS.filter(
    (c) => !colSearch.trim() || c.label.toLowerCase().includes(colSearch.toLowerCase()) || c.group.toLowerCase().includes(colSearch.toLowerCase()),
  );

  return (
    <div className="space-y-3 [&_[data-testid=save-bar-note]]:font-medium [&_[data-testid=save-bar-note]]:text-fg">
      <SaveBar
        alwaysVisible
        secondary={
          <div className="relative flex flex-wrap items-center gap-2">
            <button type="button" onClick={undo} disabled={busy || resolving || past.length === 0} aria-label="Undo" className={BUTTON_SECONDARY}>
              Undo
            </button>
            <button type="button" onClick={redo} disabled={busy || resolving || future.length === 0} aria-label="Redo" className={BUTTON_SECONDARY}>
              Redo
            </button>
            <button type="button" onClick={() => setColMenuOpen((v) => !v)} className={BUTTON_SECONDARY}>
              Columns ({cols.length} of {COLUMNS.length}) <ChevronDown className="size-3.5" aria-hidden />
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
                        <SharedCheckbox
                          checked={cols.includes(c.key)}
                          onCheckedChange={selectedValue =>
                            setCols((prev) =>
                              selectedValue === true ? Array.from(new Set([...prev, c.key])) : prev.filter((k) => k !== c.key),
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
        }
        dirty={dirty}
        saving={busy}
        onSave={() => void save()}
        disabled={resolving}
        onDiscard={discard}
        note={resolving ? undefined : `Unsaved changes in ${changes.length} ${changes.length === 1 ? "cell" : "cells"}`}
        action="cm.customer.update"
      />
      <GovernedFeedback feedback={feedback} />
      {Object.entries(held).map(([id, message]) => <p role="status" key={id}>{message}</p>)}
      {patches.map(({ id, email, row, patch }, index) => {
        if (!(id in conflicts)) return null;
        const latest = conflicts[id];
        const fields = COLUMNS.filter(({ key }) => key in patch);
        const missing = fields.some(({ key }) => latest?.unknown?.includes(key));
        const display = (value: string | boolean) => typeof value === "boolean" ? value ? "Yes" : "No" : value || "Empty";
        return (
          <section key={id} role="alert" className="space-y-2 break-words text-sm">
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface-subtle p-3">
              <TriangleAlert className="size-4" aria-hidden />
              <strong>{[row.firstName, row.lastName].filter(Boolean).join(" ") || email}’s details changed</strong>
              <span>Choose which values to keep.</span>
            </div>
            {patches.findIndex(item => item.id in conflicts) === index && (
              <p className="py-2" role="status">Unsaved changes in {changes.length} {changes.length === 1 ? "cell" : "cells"}</p>
            )}
            <p className="text-xs text-muted">{email} · Your changes were not saved.</p>
            {latest ? <>
              {fields.map(({ key, label }) => (
                <p key={key}>{label} · Current: {latest.unknown?.includes(key) ? "Unknown" : display(latest[key])} · Yours: {display(row[key])}</p>
              ))}
              <div className="flex flex-wrap items-center gap-2">
                {unselected.includes(id) ? (
                  <button type="button" className={BUTTON_SECONDARY} onClick={() => setUnselected(items => items.filter(key => key !== id))}>Select customer</button>
                ) : <>
                  <span>1 selected</span>
                  <button type="button" className="mr-auto text-xs text-muted" onClick={() => setUnselected(items => [...items, id])}>Clear selection</button>
                  <button type="button" disabled={busy} className={BUTTON_SECONDARY} onClick={() => resolve(latest, {})}>Use current values</button>
                  <button type="button" disabled={busy || missing} className={BUTTON_SECONDARY}
                    onClick={() => resolve(latest, Object.fromEntries(fields.map(({ key }) => [key, row[key]])))}>Keep mine</button>
                </>}
              </div>
            </> : <>
              <p>Could not read the current customer.</p>
              <button type="button" disabled={busy} className={BUTTON_SECONDARY} onClick={async () => { setBusy(true); await reload(id); setBusy(false); }}>Reload customer</button>
            </>}
          </section>
        );
      })}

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
              <tr className="border-b border-line whitespace-nowrap text-xs text-muted">
                <th className="px-3 py-2 font-medium">Customer</th>
                {COLUMNS.filter((c) => cols.includes(c.key)).map((c) => (
                  <th key={c.key} className="px-3 py-2 font-medium">{c.label}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {rows.map((r) => {
                const editing = patches.find(patch => patch.id === r.id)?.patch;
                return (
                <tr key={r.id} className="hover:bg-hover/40 [&_td[data-changed=true]>input]:border-fg [&_td[data-changed=true]>button]:outline">
                  <td className="max-w-48 wrap-anywhere px-3 py-1.5 font-medium text-fg">
                    <Link href={`/customers/${r.id}`} className="hover:underline">
                      {[r.firstName, r.lastName].filter(Boolean).join(" ") || r.email}
                    </Link>
                  </td>
                  {cols.includes("firstName") && (
                    <td data-changed={editing?.firstName !== undefined} className="px-2 py-1">
                      {r.unknown?.includes("firstName") ? "Unknown" : <input disabled={busy || r.id in conflicts || Boolean(held[r.id])} aria-label={`First name for ${r.email}`} value={r.firstName} onChange={(e) => updateCell(r.id, "firstName", e.target.value)} className="w-full rounded border border-line bg-surface px-2 py-1 hover:border-line focus:border-line-strong focus:bg-bg" />}
                    </td>
                  )}
                  {cols.includes("lastName") && (
                    <td data-changed={editing?.lastName !== undefined} className="px-2 py-1">
                      {r.unknown?.includes("lastName") ? "Unknown" : <input disabled={busy || r.id in conflicts || Boolean(held[r.id])} aria-label={`Last name for ${r.email}`} value={r.lastName} onChange={(e) => updateCell(r.id, "lastName", e.target.value)} className="w-full rounded border border-line bg-surface px-2 py-1 hover:border-line focus:border-line-strong focus:bg-bg" />}
                    </td>
                  )}
                  {cols.includes("email") && (
                    <td data-changed={editing?.email !== undefined} className="min-w-56 px-2 py-1">
                      {r.unknown?.includes("email") ? "Unknown" : <input disabled={busy || r.id in conflicts || Boolean(held[r.id])} aria-label={`Email for ${r.email}`} type="email" value={r.email} onChange={(e) => updateCell(r.id, "email", e.target.value)} className="w-full rounded border border-line bg-surface px-2 py-1 hover:border-line focus:border-line-strong focus:bg-bg" />}
                    </td>
                  )}
                  {cols.includes("phone") && (
                    <td data-changed={editing?.phone !== undefined} className="px-2 py-1">
                      {r.unknown?.includes("phone") ? <span aria-label="Phone not known">—</span> : <input disabled={busy || r.id in conflicts || Boolean(held[r.id])} aria-label={`Phone for ${r.email}`} value={r.phone} onChange={(e) => updateCell(r.id, "phone", e.target.value)} className="w-full rounded border border-line bg-surface px-2 py-1 hover:border-line focus:border-line-strong focus:bg-bg" />}
                    </td>
                  )}
                  {cols.includes("tags") && (
                    <td data-changed={editing?.tags !== undefined} className="px-2 py-1">
                      {r.unknown?.includes("tags") ? "Unknown" : <input disabled={busy || r.id in conflicts || Boolean(held[r.id])} aria-label={`Tags for ${r.email}`} onFocus={e => e.currentTarget.scrollIntoView({ block: "nearest", inline: "center" })} value={r.tags} onChange={(e) => updateCell(r.id, "tags", e.target.value)} className="w-full rounded border border-line bg-surface px-2 py-1 hover:border-line focus:border-line-strong focus:bg-bg" />}
                    </td>
                  )}
                  {cols.includes("taxExempt") && (
                    <td data-changed={editing?.taxExempt !== undefined} className="px-3 py-1 text-center">
                      {r.unknown?.includes("taxExempt") ? "Unknown" : <SharedCheckbox disabled={busy || r.id in conflicts || Boolean(held[r.id])} aria-label={`Tax exempt for ${r.email}`} checked={r.taxExempt} onCheckedChange={selectedValue => updateCell(r.id, "taxExempt", selectedValue === true)} className="size-4" />}
                    </td>
                  )}
                  {cols.includes("note") && (
                    <td data-changed={editing?.note !== undefined} className="px-2 py-1">
                      {r.unknown?.includes("note") ? "Unknown" : <input disabled={busy || r.id in conflicts || Boolean(held[r.id])} aria-label={`Note for ${r.email}`} value={r.note} onChange={(e) => updateCell(r.id, "note", e.target.value)} className="w-full rounded border border-line bg-surface px-2 py-1 hover:border-line focus:border-line-strong focus:bg-bg" />}
                    </td>
                  )}
                </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {changes.length > 0 && <Disclosure className="[&_summary]:text-sm! [&_summary]:font-medium! [&_summary]:text-fg!" summary={`Unsaved changes (${changes.length})`}><ChangeList changes={changes} /></Disclosure>}
    </div>
  );
}
