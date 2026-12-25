"use client";

// Search for products, collections or customers and add each selection as a chip.
// It reads the engine through the admin proxy: products and customers by their `q` filter, collections from the first page of the list.
import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import type { Picked } from "../lib/discount-form.ts";
import { callAdminApi } from "./governed-notice.tsx";
import { Input } from "./ui/input.tsx";

export type PickerKind = "products" | "collections" | "customers";

type Row = { id: string; title?: string; email?: string; firstName?: string | null; lastName?: string | null };
const labelOf = (kind: PickerKind, r: Row) =>
  kind === "customers" ? [r.firstName, r.lastName].filter(Boolean).join(" ") || r.email || r.id : r.title ?? r.id;

async function search(kind: PickerKind, q: string): Promise<Picked[]> {
  const path = kind === "collections" ? "/collections?first=100" : `/${kind}?limit=20&q=${encodeURIComponent(q)}`;
  const res = await callAdminApi<Record<string, Row[]>>(path);
  const rows = res.data?.[kind] ?? [];
  const needle = q.trim().toLowerCase();
  return rows.map((r) => ({ id: r.id, label: labelOf(kind, r) })).filter((r) => kind !== "collections" || !needle || r.label.toLowerCase().includes(needle));
}

async function resolveByIds(kind: PickerKind, ids: readonly string[]): Promise<Map<string, Picked>> {
  const map = new Map<string, Picked>();
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const res = await callAdminApi<Record<string, Row[]>>(`/${kind}?ids=${encodeURIComponent(chunk.join(","))}&limit=${chunk.length}`);
    for (const r of res.data?.[kind] ?? []) {
      map.set(r.id, { id: r.id, label: labelOf(kind, r) });
    }
  }
  return map;
}

/** Stored ids carry their id as the label until the page has looked the real names up. */
export function useResolvedLabels(kind: PickerKind, items: Picked[], onResolved: (items: Picked[]) => void) {
  const done = useRef(false);
  useEffect(() => {
    if (done.current || items.length === 0 || items.every((i) => i.label !== i.id)) return;
    done.current = true;
    const unresolvedIds = items.filter((i) => i.label === i.id).map((i) => i.id);
    void resolveByIds(kind, unresolvedIds).then((resolved) => {
      onResolved(items.map((i) => resolved.get(i.id) ?? i));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

export function ResourcePicker({ kind, label, items, onChange }: { kind: PickerKind; label: string; items: Picked[]; onChange: (items: Picked[]) => void }) {
  const [q, setQ] = useState("");
  const [results, setResults] = useState<Picked[]>([]);
  const [open, setOpen] = useState(false);
  useResolvedLabels(kind, items, onChange);

  useEffect(() => {
    if (!open) return;
    let live = true;
    const timer = setTimeout(() => void search(kind, q).then((r) => live && setResults(r)), 200);
    return () => { live = false; clearTimeout(timer); };
  }, [kind, q, open]);

  const add = (p: Picked) => { if (!items.some((i) => i.id === p.id)) onChange([...items, p]); setQ(""); setOpen(false); };
  return (
    <div className="space-y-2" data-testid={`picker-${kind}`}>
      <div className="relative">
        <Input aria-label={label} placeholder={label} value={q} onChange={(e) => { setQ(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)} />
        {open && (
          <ul role="listbox" aria-label={`${label} results`} className="absolute z-10 mt-1 max-h-56 w-full overflow-auto rounded-[var(--radius-md)] border border-line bg-bg py-1 shadow-lg">
            {results.length === 0 && <li className="px-3 py-1.5 text-[13px] text-muted">No results</li>}
            {results.map((r) => (
              <li key={r.id} role="option" aria-selected={items.some((i) => i.id === r.id)}>
                <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => add(r)} className="w-full cursor-pointer px-3 min-h-8 py-1 text-left text-[13px] hover:bg-hover">{r.label}</button>
              </li>
            ))}
          </ul>
        )}
      </div>
      {items.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {items.map((i) => (
            <li key={i.id} className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2.5 py-0.5 text-xs text-fg">
              {i.label}
              <button type="button" aria-label={`Remove ${i.label}`} onClick={() => onChange(items.filter((x) => x.id !== i.id))} className="cursor-pointer text-muted hover:text-fg"><X className="size-3" aria-hidden /></button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
