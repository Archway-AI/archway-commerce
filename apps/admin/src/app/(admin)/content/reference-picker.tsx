"use client";

import { EmptyState } from "@archwayai/ui/ui";
import { BUTTON_PRIMARY } from "@/components/page.tsx";
import { TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { callAdminApi } from "@/components/governed-notice.tsx";
import type { LandingSection, SectionReferences } from "@/lib/cms.ts";

export type ReferenceKind = keyof SectionReferences | "sections" | "pages" | "blogs" | "articles" | "policies";

type Option = { gid: string; title: string; section?: LandingSection };
type Page = { items: Option[]; next: string | null; references?: SectionReferences };

export function ReferencePicker({ kind, label, excluded, onPick }: {
  kind: ReferenceKind; label: string; excluded: string[];
  onPick: (item: Option, references?: SectionReferences) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState<Page | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState(false);
  const after = cursors.at(-1);
  useEffect(() => {
    if (!open) return;
    let current = true;
    const params = new URLSearchParams({ kind, q: query });
    if (after) params.set("after", after);
    async function load() {
      try {
        const result = await callAdminApi<Page>(`/section-references?${params}`);
        if (current) {
          setError(!result.ok || !result.data);
          setPage(result.ok ? result.data : null);
        }
      } catch { if (current) setError(true); }
    }
    const timer = setTimeout(load, query ? 180 : 0);
    return () => { current = false; clearTimeout(timer); };
  }, [open, query, kind, after, attempt]);

  function reset() { setPage(null); setError(false); }
  return <div className="space-y-2">
    <button type="button" className="cms-button" aria-expanded={open} onClick={() => {
      reset(); setCursors([]); setOpen(!open);
    }}>{label}</button>
    {open && <div>
      <input type="search" className="cms-input" aria-label={`Search ${label}`} value={query} onChange={event => {
        setQuery(event.target.value); setCursors([]); reset();
      }} />
      {error ? (
        <EmptyState role="alert" icon={<TriangleAlert aria-hidden />} title="Content reference could not load"
          description="Try opening the entry again.">
          <button type="button" className={BUTTON_PRIMARY} onClick={() => {
            reset();
            setAttempt(n => n + 1);
          }}>Try again</button>
        </EmptyState>
      ) : !page ? <p role="status">Loading…</p> : <>
        <ul>{page.items.map(item => <li key={item.gid}><button type="button" disabled={excluded.includes(item.gid)}
          onClick={() => { onPick(item, page.references); setQuery(""); setOpen(false); }}>{item.title}</button></li>)}</ul>
        {!page.items.length && <p>No matching choices.</p>}
        {!!after && <button className="cms-button" type="button" onClick={() => { reset(); setCursors(c => c.slice(0, -1)); }}>Previous choices</button>}
        {page.next && <button className="cms-button" type="button" onClick={() => { reset(); setCursors(c => [...c, page.next!]); }}>Next choices</button>}
      </>}
    </div>}
  </div>;
}
