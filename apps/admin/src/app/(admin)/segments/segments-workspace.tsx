"use client";

import { ConfirmDialog } from "../../../components/ui/dialog.tsx";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Plus, RefreshCw, Search, Trash2, Users } from "lucide-react";
import { PlainBadge } from "../../../components/badges.tsx";
import { Button } from "../../../components/ui/button.tsx";
import type { CustomerSummary } from "../../../lib/engine-types.ts";
import { formatMoney } from "../../../lib/format.ts";
import {
  group, loadMembers, PAGE_SIZE, saveSegmentChange, SEGMENT_TEMPLATES, summarizeQuery,
  type CustomerSegment, type QueryAst, type SegmentDraft, type SegmentPage,
} from "../../../lib/segments.ts";
import { SegmentRules } from "./segment-rules.tsx";

const inputCls = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-fg";

function customerDisplayName(c: CustomerSummary): string {
  return [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || c.email || "Unnamed customer";
}

function Members({ queryAst, id, shopCurrency }: { queryAst: QueryAst | null; id: string | undefined; shopCurrency: string }) {
  const [offset, setOffset] = useState(0);
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<SegmentPage | string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      try {
        const target = id ? { id } : queryAst ? { queryAst } : null;
        if (!target) return;
        const page = await loadMembers(target, offset, signal);
        if (!signal.aborted) setResult(page);
      } catch (error) {
        if (!signal.aborted) setResult(error instanceof Error ? error.message : "Could not load matching customers.");
      }
    }, id || revision ? 0 : 350);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [id, queryAst, offset, revision]);

  function refresh(next: number) {
    setResult(null);
    setOffset(next);
    setRevision(revision + 1);
  }

  return (
    <div className="mt-4 min-w-0 border-t border-line pt-4" data-testid="segment-preview-results">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold text-muted" aria-live="polite">
          Matching customers {result && typeof result !== "string" ? `(${result.total})` : ""}
        </h3>
        <Button type="button" variant="secondary" size="sm" onClick={() => refresh(0)} data-testid="preview-segment-btn">
          <RefreshCw className={`size-3.5 ${result === null ? "animate-spin" : ""}`} aria-hidden />
          Preview &amp; refresh
        </Button>
      </div>
      {typeof result === "string" && <div role="alert" className="mt-2 banner banner-err">{result}</div>}
      {result && typeof result !== "string" && (
        <>
          {result.customers.length === 0 ? (
            <div className="mt-3 rounded-[var(--radius-md)] border border-dashed border-line p-6 text-center" data-testid="segment-empty-results">
              <Users className="mx-auto size-6 text-muted" aria-hidden />
              <p className="mt-1.5 text-sm font-medium">{offset ? "No more matches on this page" : "No customers match this segment"}</p>
            </div>
          ) : (
              <div className="mt-2 min-w-0 max-w-full overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-line text-muted">
                      <th className="py-1.5 pr-3 font-medium">Customer</th>
                      <th className="py-1.5 px-2 font-medium">Email marketing</th>
                      <th className="py-1.5 px-2 font-medium">Tags</th>
                      <th className="py-1.5 px-2 text-right font-medium">Orders</th>
                      <th className="py-1.5 pl-2 text-right font-medium">Amount spent</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {result.customers.map((c) => (
                      <tr key={c.id} className="hover:bg-hover/40">
                        <td className="py-2 pr-3">
                          <Link href={`/customers/${c.id}`} className="font-medium text-fg hover:underline">
                            {customerDisplayName(c)}
                          </Link>
                          <div className="text-[11px] text-muted">{c.email}</div>
                        </td>
                        <td className="py-2 px-2">
                          <PlainBadge
                            label={c.acceptsMarketing ? "Subscribed" : "Not subscribed"}
                            tone={c.acceptsMarketing ? "success" : "neutral"}
                          />
                        </td>
                        <td className="py-2 px-2 text-muted">
                          {c.tags && c.tags.length > 0 ? c.tags.join(", ") : "—"}
                        </td>
                        <td className="py-2 px-2 text-right tabular-nums text-fg">{c.ordersCount ?? 0}</td>
                        <td className="py-2 pl-2 text-right tabular-nums text-fg">
                          {c.totalSpentMinor == null ? "—" : formatMoney(c.totalSpentMinor, c.currency ?? shopCurrency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
          )}
          {(offset > 0 || result.total > PAGE_SIZE) && (
            <div className="mt-2 flex items-center justify-end gap-2">
              <Button type="button" variant="secondary" size="sm" disabled={!offset} onClick={() => refresh(offset - PAGE_SIZE)}>Previous</Button>
              <span className="text-xs">Page {1 + offset / PAGE_SIZE}</span>
              <Button type="button" variant="secondary" size="sm" disabled={offset + PAGE_SIZE >= result.total} onClick={() => refresh(offset + PAGE_SIZE)}>Next</Button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

type Editor = { before: CustomerSegment | null; draft: SegmentDraft | null };

function edit(segment: CustomerSegment): Editor {
  const { name, description, queryAst } = segment;
  return { before: segment, draft: queryAst ? { name, description, queryAst } : null };
}

function complete(query: QueryAst): boolean {
  return query.predicates.every((p) => "predicates" in p ? complete(p) : String(p.value).trim() !== "");
}

export function SegmentsWorkspace({ segments, initialSelectedId, shopCurrency }: {
  segments: CustomerSegment[];
  initialSelectedId: string | null;
  shopCurrency: string;
}) {
  const router = useRouter();
  const [deleting, setDeleting] = useState<CustomerSegment | null>(null);
  const [listSearch, setListSearch] = useState("");
  const [editor, setEditor] = useState<Editor | null>(() => {
    const selected = segments.find((s) => s.id === initialSelectedId);
    return selected ? edit(selected) : null;
  });
  const [saving, setSaving] = useState(false);
  const [banner, setBanner] = useState<{ tone: "ok" | "err" | "info"; text: string } | null>(null);

  function open(next: Editor | null) {
    setEditor(next);
    setBanner(null);
    router.replace(next?.before ? `/segments?id=${encodeURIComponent(next.before.id)}` : "/segments", { scroll: false });
  }

  async function persist(change: Parameters<typeof saveSegmentChange>[0]) {
    if (saving) return;
    setSaving(true);
    setBanner(null);
    try {
      const result = await saveSegmentChange(change);
      if (result.kind === "approval") {
        setBanner({ tone: "info", text: "Segment change sent for approval." });
        return;
      }
      if (result.kind === "saved") {
        open(edit(result.segment));
        setBanner({ tone: "ok", text: `${change.before ? "Updated" : "Saved"} segment "${result.segment.name}".` });
      } else {
        if (editor?.before?.id === change.before?.id) open(null);
        setBanner({ tone: "ok", text: "Segment deleted." });
      }
      router.refresh();
    } catch (error) {
      setBanner({ tone: "err", text: error instanceof Error ? error.message : "Could not save this segment." });
    } finally {
      setSaving(false);
    }
  }

  const filteredSegments = segments.filter((s) =>
    `${s.name} ${s.description ?? ""} ${summarizeQuery(s.queryAst)}`.toLowerCase().includes(listSearch.trim().toLowerCase()),
  );
  const draft = editor?.draft;
  const savedId = editor && editor.before?.queryAst === draft?.queryAst ? editor.before?.id : undefined;

  return (
    <div className="min-w-0 space-y-4">
      {deleting && (
        <ConfirmDialog
          open
          onOpenChange={() => setDeleting(null)}
          title={`Delete “${deleting.name}”?`}
          description="This removes the segment for everyone in this store."
          confirmLabel="Delete segment"
          danger
          busy={saving}
          onConfirm={async () => {
            await persist({ kind: "delete", before: deleting });
            setDeleting(null);
          }}
        />
      )}
      {banner && (
        <div role={banner.tone === "err" ? "alert" : "status"} data-testid="segments-banner" className={banner.tone === "err" ? "banner banner-err" : banner.tone === "ok" ? "banner banner-ok" : "banner banner-info"}>
          {banner.text}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
          <input type="search" aria-label="Search saved segments" placeholder="Search saved segments" value={listSearch}
            onChange={(e) => setListSearch(e.target.value)} className={`${inputCls} pl-8`} />
        </div>
        <Button type="button" size="sm" disabled={saving} data-testid="create-segment-btn"
          onClick={() => open({ before: null, draft: { name: "", description: null, queryAst: group({ field: "tag", op: "has", value: "" }) } })}>
          <Plus className="size-3.5" aria-hidden /> Create segment
        </Button>
      </div>
      {editor?.before && !draft && (
        <section className="min-w-0 rounded-[var(--radius-lg)] border border-line bg-surface p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">{editor.before.name}</h2>
            <Button type="button" variant="secondary" size="sm" onClick={() => open(null)}>Close</Button>
          </div>
          <p className="text-xs text-muted">Your key cannot view or edit this definition.</p>
          <Members key={editor.before.id} queryAst={null} id={editor.before.id} shopCurrency={shopCurrency} />
        </section>
      )}
      {editor && draft && (
        <section aria-labelledby="segment-builder-heading" className="min-w-0 rounded-[var(--radius-lg)] border border-line bg-surface p-4" data-testid="segment-builder">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
            <h2 id="segment-builder-heading" className="text-sm font-semibold">{editor.before ? "Edit segment" : "New customer segment"}</h2>
            <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={() => open(null)}>Close editor</Button>
          </div>
          <form onSubmit={(e) => {
            e.preventDefault();
            void persist({ kind: "save", before: editor.before, draft: { ...draft, name: draft.name.trim() } });
          }}>
            <fieldset disabled={saving} className="mt-4 min-w-0 space-y-4">
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="text-xs font-medium">Segment name
                  <input className={`mt-1 ${inputCls}`} value={draft.name} required maxLength={120}
                    onChange={(e) => setEditor({ ...editor, draft: { ...draft, name: e.target.value } })} />
                </label>
                <label className="text-xs font-medium">Description
                  <input className={`mt-1 ${inputCls}`} value={draft.description ?? ""} maxLength={2000}
                    onChange={(e) => setEditor({ ...editor, draft: { ...draft, description: e.target.value || null } })} />
                </label>
              </div>
              <SegmentRules query={draft.queryAst} change={(queryAst) => setEditor({ ...editor, draft: { ...draft, queryAst } })} />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 break-words text-xs text-muted" data-testid="segment-query-preview">{summarizeQuery(draft.queryAst)}</p>
                <Button type="submit" size="sm" disabled={!draft.name.trim() || !complete(draft.queryAst)} data-testid="save-segment-btn">
                  {saving ? "Saving…" : editor.before ? "Update segment" : "Save segment"}
                </Button>
              </div>
            </fieldset>
          </form>
          {complete(draft.queryAst) && (
            <Members key={savedId ? `${savedId}-${editor.before?.version}` : JSON.stringify(draft.queryAst)}
              queryAst={draft.queryAst} id={savedId} shopCurrency={shopCurrency} />
          )}
        </section>
      )}

      <section className="rounded-[var(--radius-lg)] border border-line bg-surface" aria-labelledby="saved-segments-heading">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div>
            <h2 id="saved-segments-heading" className="text-sm font-semibold text-fg">
              Saved segments ({segments.length})
            </h2>
            <p className="text-xs text-muted">Shared across this store. Open a segment to see its current members.</p>
          </div>
        </div>

        {filteredSegments.length === 0 ? (
          <div className="p-8 text-center" data-testid="saved-segments-empty">
            <Users className="mx-auto size-8 text-muted" aria-hidden />
            <p className="mt-2 text-sm font-medium text-fg">
              {segments.length === 0 ? "No saved segments yet" : "No saved segments match your search"}
            </p>
            <p className="mt-1 text-xs text-muted">
              Create a custom segment above or start from one of the templates below.
            </p>
          </div>
        ) : (
          <div className="min-w-0 max-w-full overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm" data-testid="saved-segments-table">
              <thead>
                <tr className="border-b border-line bg-surface-subtle text-xs font-medium text-muted">
                  <th className="px-4 py-2">Segment</th>
                  <th className="px-3 py-2">Definition</th>
                  <th className="px-4 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {filteredSegments.map((seg) => {
                  const active = editor?.before?.id === seg.id;
                  return (
                    <tr key={seg.id} className={active ? "bg-surface-subtle" : "hover:bg-hover/40"}>
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          disabled={saving} onClick={() => open(edit(seg))}
                          className="text-left font-medium text-fg hover:underline"
                        >
                          {seg.name}
                        </button>
                      </td>
                      <td className="px-3 py-3 text-xs text-muted">
                        {summarizeQuery(seg.queryAst)}
                      </td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={() => open(edit(seg))}>
                            Open
                          </Button>
                            <Button
                              type="button"
                              variant="destructive-outline"
                              size="sm"
                              aria-label={`Delete ${seg.name}`}
                              disabled={saving}
                              onClick={() => setDeleting(seg)}
                            >
                              <Trash2 className="size-3.5" aria-hidden />
                            </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="rounded-[var(--radius-lg)] border border-line bg-surface p-4" aria-labelledby="segment-templates-heading">
        <h2 id="segment-templates-heading" className="text-sm font-semibold text-fg">
          Starter templates
        </h2>
        <p className="mt-0.5 text-xs text-muted">
          Load a preset into the segment editor, preview live membership, and save it to your list.
        </p>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {SEGMENT_TEMPLATES.map((tpl) => {
            return (
              <div
                key={tpl.name}
                className="flex flex-col justify-between rounded-[var(--radius-md)] border border-line bg-surface-subtle p-3"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-fg">{tpl.name}</span>
                  </div>
                  <p className="mt-1 text-xs text-muted">{tpl.description}</p>
                </div>
                <div className="mt-3">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={saving}
                    onClick={() => open({ before: null, draft: tpl })}
                  >
                    Use template
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

    </div>
  );
}
