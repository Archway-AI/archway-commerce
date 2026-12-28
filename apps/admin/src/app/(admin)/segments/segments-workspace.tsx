"use client";

import { Card, CardHeader, CardTitle, DataTable, Disclosure } from "@archwayai/ui/ui";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { TitleSlot } from "../../../components/frame-page.tsx";
import { LeaveGuard } from "../../../components/save-bar.tsx";
import { RefreshCw, Search, Users } from "lucide-react";
import { PlainBadge } from "../../../components/badges.tsx";
import { Button } from "../../../components/ui/button.tsx";
import type { CustomerSummary } from "../../../lib/engine-types.ts";
import { formatMoney } from "../../../lib/format.ts";
import {
  group, knownRule, loadMembers, PAGE_SIZE, saveSegmentChange, SEGMENT_TEMPLATES, summarizeQuery,
  type CustomerSegment, type QueryAst, type SegmentDraft, type SegmentPage,
} from "../../../lib/segments.ts";
import { SegmentRules } from "./segment-rules.tsx";

const inputCls = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-[var(--ds-card)] px-2.5 py-1.5 text-sm text-fg";

function customerDisplayName(c: CustomerSummary): string {
  return [c.firstName, c.lastName].filter(Boolean).join(" ").trim() || c.email || "Unnamed customer";
}

function Members({ queryAst, id, shopCurrency }: { queryAst: QueryAst | null; id: string | undefined; shopCurrency: string }) {
  const [counted, setCounted] = useState("");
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
        if (!signal.aborted) {
          setCounted(new Date().toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" }));
          setResult(page);
        }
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
    <Card className="mt-4 min-w-0" data-testid="segment-preview-results">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle aria-live="polite">
          {result && typeof result !== "string" ? `${result.total.toLocaleString("en-US")} ${result.total === 1 ? "customer matches" : "customers match"}` : "Matching customers"}
        </CardTitle>
        <Button type="button" variant="secondary" size="sm" onClick={() => refresh(0)} data-testid="preview-segment-btn">
          <RefreshCw className={`size-3.5 ${result === null ? "animate-spin" : ""}`} aria-hidden />
          <span title={counted ? `Checked ${counted}` : undefined}>Refresh preview</span>
        </Button>
      </CardHeader>
      {typeof result === "string" && <div role="alert" className="mt-2 banner banner-err">{result}</div>}
      {result && typeof result !== "string" && (
        <>
          {result.customers.length === 0 ? (
            <div className="mt-3 rounded-[var(--radius-md)] border border-dashed border-line p-6 text-center" data-testid="segment-empty-results">
              <Users className="mx-auto size-6 text-muted" aria-hidden />
              <p className="mt-1.5 text-sm font-medium">{offset ? "No more matches on this page" : "No customers match this group"}</p>
            </div>
          ) : (
              <DataTable label="Group members" rows={result.customers} rowId={c => c.id}
                  columns={[
                    { id: "name", label: "Customer", phone: "primary", cell: c => (
                      <Link className="inline-flex items-center gap-2 wrap-anywhere hover:underline" href={`/customers/${c.id}`} title={c.email ?? undefined}>
                        <span aria-hidden className="inline-grid size-7 shrink-0 place-items-center rounded-full bg-surface-strong text-xs">
                          {[c.firstName, c.lastName].map(part => part?.trim().charAt(0)).join("").toUpperCase() || c.email?.charAt(0).toUpperCase() || "—"}
                        </span>
                        {customerDisplayName(c)}
                      </Link>
                    ) },
                    { id: "marketing", width: "15%", label: "Email marketing", phone: "state", cell: c => <PlainBadge
                      label={c.acceptsMarketing === undefined ? "—" : c.acceptsMarketing ? "Subscribed" : "Not subscribed"}
                      tone={c.acceptsMarketing ? "success" : "neutral"} /> },
                    { id: "tags", width: "18%", label: "Tags", phone: "secondary", cell: c => (
                      <>{c.tags?.join(", ") || "—"}<span className="stock-phone"> · Orders {c.ordersCount ?? "—"}</span></>
                    ) },
                    { id: "orders", width: "8%", label: "Orders", align: "right", cell: c => c.ordersCount ?? "—" },
                    { id: "spent", width: "15%", label: "Amount spent", phone: "value", align: "right", cell: c => c.totalSpentMinor == null ? "—" : formatMoney(c.totalSpentMinor, c.currency ?? shopCurrency) },
                  ]} />
          )}
          {(offset > 0 || result.customers.length > 0) && (
            <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-2">
              {result.customers.length > 0 && <span className="mr-auto text-xs text-muted">
                {offset + 1} to {offset + result.customers.length} of {result.total.toLocaleString("en-US")}
              </span>}
              {offset > 0 && <Button type="button" variant="secondary" size="sm" onClick={() => refresh(offset - PAGE_SIZE)}>Previous</Button>}
              {offset + PAGE_SIZE < result.total && <Button type="button" variant="secondary" size="sm" onClick={() => refresh(offset + PAGE_SIZE)}>Show more</Button>}
            </div>
          )}
        </>
      )}
    </Card>
  );
}

type Editor = { before: CustomerSegment | null; draft: SegmentDraft | null };

function edit(segment: CustomerSegment): Editor {
  const { name, description, queryAst } = segment;
  return { before: segment, draft: queryAst ? { name, description, queryAst } : null };
}

function complete(query: QueryAst): boolean {
  return query.predicates.every((p) => "predicates" in p ? complete(p) : !knownRule(p) || String(p.value).trim() !== "");
}

export function SegmentsWorkspace({ segments, initialSelectedId, shopCurrency, template }: {
  template?: string | undefined;
  segments: CustomerSegment[];
  initialSelectedId: string | null;
  shopCurrency: string;
}) {
  const router = useRouter();
  const [listSearch, setListSearch] = useState("");
  function initialEditor(): Editor | null {
    const selected = segments.find((s) => s.id === initialSelectedId);
    if (selected) return edit(selected);
    if (template === undefined) return null;
    return { before: null, draft: SEGMENT_TEMPLATES[Number(template)] ?? { name: "", description: null, queryAst: group({ field: "tag", op: "has", value: "" }) } };
  }
  const route = initialSelectedId ?? `new:${template}`;
  const [previousRoute, setPreviousRoute] = useState(route);
  const [editor, setEditor] = useState(initialEditor);
  const [saving, setSaving] = useState(false);
  const [banner, setBanner] = useState<{ tone: "ok" | "err" | "info"; text: string } | null>(null);

  // Creating a group changes the URL. Keep its confirmation and any subsequent edits.
  if (previousRoute !== route) {
    setPreviousRoute(route);
    if (!initialSelectedId || editor?.before?.id !== initialSelectedId) {
      setEditor(initialEditor());
      setBanner(null);
    }
  }

  function open(next: Editor | null) {
    if (next?.before) router.push(`/segments?id=${encodeURIComponent(next.before.id)}`);
    else router.push("/segments");
  }

  async function persist(change: Parameters<typeof saveSegmentChange>[0]) {
    if (saving) return;
    setSaving(true);
    setBanner(null);
    try {
      const result = await saveSegmentChange(change);
      if (result.kind === "approval") {
        setBanner({ tone: "info", text: "Group change sent for approval." });
        return;
      }
      if (result.kind === "saved") {
        setEditor(edit(result.segment));
        if (!change.before) router.replace(`/segments?id=${encodeURIComponent(result.segment.id)}`);
        setBanner({ tone: "ok", text: `${change.before ? "Updated" : "Saved"} group "${result.segment.name}".` });
      } else {
        if (editor?.before?.id === change.before?.id) open(null);
        setBanner({ tone: "ok", text: "Group deleted." });
      }
      router.refresh();
    } catch (error) {
      setBanner({ tone: "err", text: error instanceof Error ? error.message : "Could not save this group." });
    } finally {
      setSaving(false);
    }
  }

  const filteredSegments = segments.filter((s) =>
    `${s.name} ${s.description ?? ""} ${summarizeQuery(s.queryAst)} ${summarizeQuery(s.queryAst, true, shopCurrency)}`.toLowerCase().includes(listSearch.trim().toLowerCase()),
  );
  const draft = editor?.draft;
  const dirty = Boolean(draft && (!editor?.before || draft.name !== editor.before.name ||
    draft.description !== editor.before.description || JSON.stringify(draft.queryAst) !== JSON.stringify(editor.before.queryAst)));
  const savedId = editor && editor.before?.queryAst === draft?.queryAst ? editor.before?.id : undefined;

  return (
    <div className="min-w-0 space-y-4">
      {banner && (
        <div role={banner.tone === "err" ? "alert" : "status"} data-testid="segments-banner" className={banner.tone === "err" ? "banner banner-err" : banner.tone === "ok" ? "banner banner-ok" : "banner banner-info"}>
          {banner.text}
        </div>
      )}
      {!editor && <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[13px] text-muted">Shared across this store. Open a group to see who is in it now.</p>
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
          <input type="search" aria-label="Search groups" placeholder="Search groups" value={listSearch}
            onChange={(e) => setListSearch(e.target.value)} className={`${inputCls} pl-8 text-[13px]!`} />
        </div>
        <TitleSlot>
          <Button type="button" size="sm" disabled={saving} data-testid="create-segment-btn" onClick={() => router.push("/segments?new=blank")}>New group</Button>
        </TitleSlot>
      </div>}
      {editor?.before && !draft && (
        <section className="min-w-0 rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">{editor.before.name}</h2>
            <Button type="button" variant="secondary" size="sm" onClick={() => open(null)}>Close</Button>
          </div>
          <p className="text-xs text-muted">Your key cannot view or edit this definition.</p>
          <Members key={editor.before.id} queryAst={null} id={editor.before.id} shopCurrency={shopCurrency} />
        </section>
      )}
      {editor && draft && (
        <>
        <section aria-labelledby="segment-builder-heading" className="min-w-0 rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)] p-4" data-testid="segment-builder">
          <LeaveGuard dirty={dirty} />
          <h2 id="segment-builder-heading" className="-mx-4 border-b border-line px-4 pb-3 text-sm font-medium">Group</h2>
          <TitleSlot>
            {dirty && editor.before && <Button type="button" variant="secondary" size="sm" disabled={saving}
              onClick={() => setEditor(edit(editor.before!))}>Discard</Button>}
            <Link href="/segments" className="rounded border border-line px-3 py-1.5 text-[13px] font-medium">Close</Link>
            <Button form="group-editor" type="submit" size="sm" disabled={saving || !dirty || !draft.name.trim() || !complete(draft.queryAst)} data-testid="save-segment-btn">
              {saving ? "Saving…" : "Save"}
            </Button>
          </TitleSlot>
          <form id="group-editor" onSubmit={(e) => {
            e.preventDefault();
            if (!dirty || !complete(draft.queryAst)) return;
            void persist({ kind: "save", before: editor.before, draft: { ...draft, name: draft.name.trim() } });
          }}>
            <fieldset disabled={saving} className="mt-4 min-w-0 space-y-4">
              <div className="grid gap-3 sm:grid-cols-[minmax(0,2fr)_minmax(0,5fr)]">
                <label className="text-[13px] font-medium">Group name
                  <input className={`mt-1 font-normal ${inputCls}`} value={draft.name} required maxLength={120}
                    onChange={(e) => setEditor({ ...editor, draft: { ...draft, name: e.target.value } })} />
                </label>
                <label className="text-[13px] font-medium">Description
                  <input className={`mt-1 font-normal ${inputCls}`} value={draft.description ?? ""} maxLength={2000}
                    onChange={(e) => setEditor({ ...editor, draft: { ...draft, description: e.target.value || null } })} />
                </label>
              </div>
              <SegmentRules query={draft.queryAst} change={(queryAst) => setEditor({ ...editor, draft: { ...draft, queryAst } })} />
              <Disclosure className="text-xs text-muted" summary="For developers">
                <p className="mt-2 break-words" data-testid="segment-query-preview">{summarizeQuery(draft.queryAst)}</p>
                <pre className="mt-2 overflow-auto">{JSON.stringify(draft.queryAst, null, 2)}</pre>
              </Disclosure>
            </fieldset>
          </form>
        </section>
          {complete(draft.queryAst) && (
            <Members key={savedId ? `${savedId}-${editor.before?.version}` : JSON.stringify(draft.queryAst)}
              queryAst={draft.queryAst} id={savedId} shopCurrency={shopCurrency} />
          )}
        </>
      )}

      {!editor && <>
      <section className="rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)]" aria-labelledby="saved-segments-heading">
        <h2 id="saved-segments-heading" className="sr-only">Saved groups ({segments.length})</h2>
        {filteredSegments.length === 0 ? (
          <div className="p-8 text-center" data-testid="saved-segments-empty">
            <Users className="mx-auto size-8 text-muted" aria-hidden />
            <p className="mt-2 text-sm font-medium text-fg">
              {segments.length === 0 ? "No saved groups yet" : "No saved groups match your search"}
            </p>
            <p className="mt-1 text-xs text-muted">
              Create a custom group above or start from one of the templates below.
            </p>
          </div>
        ) : (
          <div className="min-w-0 max-w-full overflow-x-auto">
            <div data-testid="saved-segments-table">
              <DataTable label="Saved groups" rows={filteredSegments} rowId={seg => seg.id}
                columns={[
                  { id: "name", label: "Group", phone: "primary", cell: seg => (
                    <button type="button" disabled={saving} onClick={() => open(edit(seg))} className="text-left font-medium hover:underline">{seg.name}</button>
                  ) },
                  { id: "rule", label: "Definition", phone: "secondary", cell: seg => <span className="text-[13px] text-muted">{summarizeQuery(seg.queryAst, true, shopCurrency)}</span> },
                ]}
                rowActions={seg => (
                <div className="inline-flex items-center gap-1.5">
                  <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => open(edit(seg))}>
                    Open
                  </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`Delete ${seg.name}`}
                      disabled={saving}
                      onClick={() => {
                        if (window.confirm(`Delete "${seg.name}" for everyone in this store?`)) {
                          void persist({ kind: "delete", before: seg });
                        }
                      }}
                    >
                      Delete
                    </Button>
                </div>
                )} />
            </div>
          </div>
        )}
      </section>

      <section className="pt-2" aria-labelledby="segment-templates-heading">
        <h2 id="segment-templates-heading" className="text-[15px] font-semibold text-fg">
          Start from a template
        </h2>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {SEGMENT_TEMPLATES.map((tpl, index) => {
            return (
              <div
                key={tpl.name}
                className="flex flex-col rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)] p-4"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium text-fg">{tpl.name}</span>
                  </div>
                  <p className="mt-2 text-[13px] text-muted">{tpl.description}</p>
                </div>
                <div className="mt-3">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={saving}
                    onClick={() => router.push(`/segments?new=${index}`)}
                  >
                    Use template
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </section>
      </>}
    </div>
  );
}
