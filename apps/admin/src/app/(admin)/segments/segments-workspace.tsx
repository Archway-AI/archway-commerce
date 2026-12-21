"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useMemo, useState } from "react";
import { ExternalLink, Filter, Plus, RefreshCw, Search, Trash2, Users } from "lucide-react";
import { PlainBadge } from "../../../components/badges.tsx";
import { Button } from "../../../components/ui/button.tsx";
import type { CustomerListResponse, CustomerSummary } from "../../../lib/engine-types.ts";
import { formatMoney } from "../../../lib/format.ts";
import {
  EMPTY_CRITERIA,
  evaluateSegmentMembers,
  loadSegmentCustomers,
  formatSegmentQuery,
  saveSegmentChange,
  SEGMENT_TEMPLATES,
  segmentCustomerQuery,
  segmentCustomersPageHref,
  segmentPoolNotice,
  SEGMENTS_PREFERENCE_KEY,
  summarizeSegmentCriteria,
  validateSegmentDraft,
  type CustomerSegment,
  type SegmentChange,
  type SegmentCriteria,
  type SegmentCustomerPool,
  type SegmentMarketingFilter,
} from "../../../lib/segments.ts";
import { NativeSelect } from "../../../components/ui/native-select.tsx";

const inputCls =
  "w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-fg placeholder:text-muted focus:border-fg focus:outline-none";

/** One page of the engine's customer list through the admin proxy. */
async function customerPage(query: string) {
  const res = await fetch(`/api/admin/customers?${query}`, { cache: "no-store" });
  const json = (await res.json().catch(() => null)) as (CustomerListResponse & { error?: string }) | null;
  return res.ok && json
    ? { ok: true as const, data: json }
    : { ok: false as const, error: json?.error ?? `the engine answered ${res.status}` };
}

function customerDisplayName(c: CustomerSummary): string {
  const full = [c.firstName, c.lastName].filter((s) => Boolean(s && s.trim())).join(" ").trim();
  return full || c.email || "Unnamed customer";
}

export function SegmentsWorkspace({
  initialSegments,
  initialVersion,
  initialPool,
  initialSelectedId,
  shopCurrency,
  canSave,
}: {
  initialSegments: CustomerSegment[];
  initialVersion: number;
  initialPool: SegmentCustomerPool;
  initialSelectedId: string | null;
  shopCurrency: string;
  canSave: boolean;
}) {
  const router = useRouter();
  const [segments, setSegments] = useState<CustomerSegment[]>(initialSegments);
  const [prefVersion, setPrefVersion] = useState<number>(initialVersion);
  const [pool, setPool] = useState<SegmentCustomerPool>(initialPool);
  const [listSearch, setListSearch] = useState("");

  const initialSegment = initialSelectedId
    ? initialSegments.find((s) => s.id === initialSelectedId) ?? null
    : null;

  const [editingId, setEditingId] = useState<string | null>(initialSegment?.id ?? null);
  const [builderOpen, setBuilderOpen] = useState<boolean>(Boolean(initialSegment));
  const [name, setName] = useState(initialSegment?.name ?? "");
  const [marketing, setMarketing] = useState<SegmentMarketingFilter>(initialSegment?.criteria.marketing ?? "all");
  const [tag, setTag] = useState(initialSegment?.criteria.tag ?? "");
  const [q, setQ] = useState(initialSegment?.criteria.q ?? "");
  const [minOrders, setMinOrders] = useState(
    initialSegment?.criteria.minOrders !== null && initialSegment?.criteria.minOrders !== undefined
      ? String(initialSegment.criteria.minOrders)
      : "",
  );
  const [minSpentMajor, setMinSpentMajor] = useState(
    initialSegment?.criteria.minSpentMajor !== null && initialSegment?.criteria.minSpentMajor !== undefined
      ? String(initialSegment.criteria.minSpentMajor)
      : "",
  );

  const [liveMatches, setLiveMatches] = useState<{ key: string; pool: SegmentCustomerPool } | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [refreshedAt, setRefreshedAt] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ tone: "ok" | "err" | "info"; text: string } | null>(null);

  const currentCriteria = useMemo<SegmentCriteria>(() => {
    const ordersNum = minOrders.trim() === "" ? null : Number(minOrders);
    const spentNum = minSpentMajor.trim() === "" ? null : Number(minSpentMajor);
    return {
      marketing,
      tag: tag.trim(),
      q: q.trim(),
      minOrders: ordersNum !== null && Number.isInteger(ordersNum) && ordersNum >= 0 ? ordersNum : null,
      minSpentMajor: spentNum !== null && Number.isFinite(spentNum) && spentNum >= 0 ? spentNum : null,
    };
  }, [marketing, tag, q, minOrders, minSpentMajor]);

  const criteriaKey = useMemo(() => JSON.stringify(currentCriteria), [currentCriteria]);
  const preview = useMemo(() => {
    const source = liveMatches && liveMatches.key === criteriaKey ? liveMatches.pool : pool;
    return { members: evaluateSegmentMembers(source.customers, currentCriteria, shopCurrency), notice: segmentPoolNotice(source) };
  }, [liveMatches, criteriaKey, pool, currentCriteria, shopCurrency]);
  const previewMembers = preview.members;

  const fetchLivePreview = useCallback(async (criteria: SegmentCriteria, alsoRefreshPool = false) => {
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const [matches, everyone] = await Promise.all([
        loadSegmentCustomers(customerPage, segmentCustomerQuery(criteria)),
        alsoRefreshPool ? loadSegmentCustomers(customerPage, segmentCustomerQuery(EMPTY_CRITERIA)) : Promise.resolve(null),
      ]);
      if (matches.error && matches.customers.length === 0) {
        setPreviewError(`Could not load matching customers (${matches.error}).`);
        return;
      }
      setLiveMatches({ key: JSON.stringify(criteria), pool: matches });
      if (everyone && everyone.customers.length > 0) setPool(everyone);
      setRefreshedAt(new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
    } catch {
      setPreviewError("Could not reach the Commerce engine to evaluate segment membership.");
    } finally {
      setPreviewLoading(false);
    }
  }, []);

  function openNew(template?: { name: string; criteria: SegmentCriteria }) {
    const c = template?.criteria ?? EMPTY_CRITERIA;
    setEditingId(null);
    setName(template?.name ?? "");
    setMarketing(c.marketing);
    setTag(c.tag);
    setQ(c.q);
    setMinOrders(c.minOrders !== null ? String(c.minOrders) : "");
    setMinSpentMajor(c.minSpentMajor !== null ? String(c.minSpentMajor) : "");
    setFormError(null);
    setBuilderOpen(true);
    void fetchLivePreview(c, false);
  }

  function openSegment(seg: CustomerSegment) {
    setEditingId(seg.id);
    setName(seg.name);
    setMarketing(seg.criteria.marketing);
    setTag(seg.criteria.tag);
    setQ(seg.criteria.q);
    setMinOrders(seg.criteria.minOrders !== null ? String(seg.criteria.minOrders) : "");
    setMinSpentMajor(seg.criteria.minSpentMajor !== null ? String(seg.criteria.minSpentMajor) : "");
    setFormError(null);
    setBuilderOpen(true);
    router.replace(`/segments?id=${encodeURIComponent(seg.id)}`, { scroll: false });
    void fetchLivePreview(seg.criteria, true);
  }

  async function persistChange(change: SegmentChange, successText: string, openedId?: string | null) {
    setSaving(true);
    setFormError(null);
    try {
      const result = await saveSegmentChange(change, { list: segments, version: prefVersion });
      if (result.kind === "approval") {
        setBanner({ tone: "info", text: "Segment change sent for approval. It applies once an owner approves it." });
        return false;
      }
      if (result.kind === "error") {
        setFormError(result.message);
        return false;
      }
      setSegments(result.list);
      setPrefVersion(result.version);
      if (result.kind === "conflict") {
        setFormError(result.message);
        return false;
      }
      setBanner({ tone: "ok", text: successText });
      if (openedId !== undefined) {
        setEditingId(openedId);
        if (openedId) router.replace(`/segments?id=${encodeURIComponent(openedId)}`, { scroll: false });
        else router.replace("/segments", { scroll: false });
      }
      router.refresh();
      return true;
    } catch {
      setFormError("Could not reach the Commerce engine to save this segment.");
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!canSave || saving) return;
    const valid = validateSegmentDraft({ name, marketing, tag, q, minOrders, minSpentMajor });
    if (!valid.ok) {
      setFormError(valid.error);
      return;
    }

    const dup = segments.find(
      (s) => s.id !== editingId && s.name.toLowerCase() === valid.name.toLowerCase(),
    );
    if (dup) {
      setFormError(`A segment named "${valid.name}" already exists.`);
      return;
    }

    const nowIso = new Date().toISOString();
    const id = editingId ?? `seg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const record: CustomerSegment = {
      id,
      name: valid.name,
      criteria: valid.criteria,
      updatedAt: nowIso,
    };
    const before = editingId ? segments.find((s) => s.id === editingId) ?? null : null;

    await persistChange(
      { kind: "save", segment: record, before },
      editingId ? `Updated segment "${valid.name}".` : `Saved segment "${valid.name}".`,
      id,
    );
  }

  async function handleDelete(seg: CustomerSegment) {
    if (!canSave || saving) return;
    const ok = await persistChange({ kind: "delete", before: seg }, `Deleted segment "${seg.name}".`, editingId === seg.id ? null : undefined);
    if (ok && editingId === seg.id) {
      setBuilderOpen(false);
    }
  }

  const filteredSegments = useMemo(() => {
    const needle = listSearch.trim().toLowerCase();
    if (!needle) return segments;
    return segments.filter((s) => {
      const rules = summarizeSegmentCriteria(s.criteria).join(" ");
      return `${s.name} ${rules}`.toLowerCase().includes(needle);
    });
  }, [segments, listSearch]);

  const totalCustomers = pool.customers.length;
  const poolNotice = segmentPoolNotice(pool);

  return (
    <div className="space-y-4">
      {banner && (
        <div
          role={banner.tone === "err" ? "alert" : "status"}
          aria-live="polite"
          data-testid="segments-banner"
          className={
            banner.tone === "err" ? "banner banner-err" : banner.tone === "ok" ? "banner banner-ok" : "banner banner-info"
          }
        >
          {banner.text}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
          <input
            type="search"
            aria-label="Search saved segments"
            placeholder="Search saved segments"
            value={listSearch}
            onChange={(e) => setListSearch(e.target.value)}
            className="h-8 w-64 rounded-[var(--radius-sm)] border border-line-strong bg-surface pl-8 pr-2.5 text-xs text-fg placeholder:text-muted focus:border-fg focus:outline-none"
          />
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void fetchLivePreview(currentCriteria, true)}
            disabled={previewLoading}
            data-testid="refresh-all-segments-btn"
          >
            <RefreshCw className={`size-3.5 ${previewLoading ? "animate-spin" : ""}`} aria-hidden />
            Refresh membership
          </Button>
          <Button type="button" variant="default" size="sm" onClick={() => openNew()} data-testid="create-segment-btn">
            <Plus className="size-3.5" aria-hidden />
            Create segment
          </Button>
        </div>
      </div>

      {builderOpen && (
        <section
          aria-labelledby="segment-builder-heading"
          className="rounded-[var(--radius-lg)] border border-line bg-surface p-4"
          data-testid="segment-builder"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
            <div className="flex items-center gap-2">
              <Filter className="size-4 text-muted" aria-hidden />
              <h2 id="segment-builder-heading" className="text-sm font-semibold text-fg">
                {editingId ? `Edit segment: ${name || "Untitled"}` : "New customer segment"}
              </h2>
            </div>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => {
                  setBuilderOpen(false);
                  setEditingId(null);
                  router.replace("/segments", { scroll: false });
                }}
              >
                Close editor
              </Button>
            </div>
          </div>

          <form onSubmit={handleSave} className="mt-4 space-y-4">
            {formError && (
              <div role="alert" className="banner banner-err" data-testid="segment-form-error">
                {formError}
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <div className="sm:col-span-2 lg:col-span-1">
                <label htmlFor="segment-name" className="block text-xs font-medium text-fg">
                  Segment name
                </label>
                <input
                  id="segment-name"
                  type="text"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Subscribed VIP buyers"
                  className={`mt-1 ${inputCls}`}
                />
              </div>

              <div>
                <label htmlFor="segment-marketing" className="block text-xs font-medium text-fg">
                  Email marketing status
                </label>
                <NativeSelect
                  id="segment-marketing"
                  value={marketing}
                  onChange={(e) => setMarketing(e.target.value as SegmentMarketingFilter)}
                  className={`mt-1 ${inputCls}`}
                >
                  <option value="all">Any marketing status</option>
                  <option value="subscribed">Subscribed</option>
                  <option value="unsubscribed">Unsubscribed</option>
                </NativeSelect>
              </div>

              <div>
                <label htmlFor="segment-tag" className="block text-xs font-medium text-fg">
                  Customer tag
                </label>
                <input
                  id="segment-tag"
                  type="text"
                  value={tag}
                  onChange={(e) => setTag(e.target.value)}
                  placeholder="e.g. vip"
                  className={`mt-1 ${inputCls}`}
                />
              </div>

              <div>
                <label htmlFor="segment-search" className="block text-xs font-medium text-fg">
                  Name or email contains
                </label>
                <input
                  id="segment-search"
                  type="text"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder="e.g. @example.com"
                  className={`mt-1 ${inputCls}`}
                />
              </div>

              <div>
                <label htmlFor="segment-min-orders" className="block text-xs font-medium text-fg">
                  Minimum orders
                </label>
                <input
                  id="segment-min-orders"
                  type="number"
                  min={0}
                  step={1}
                  value={minOrders}
                  onChange={(e) => setMinOrders(e.target.value)}
                  placeholder="Any"
                  className={`mt-1 ${inputCls}`}
                />
              </div>

              <div>
                <label htmlFor="segment-min-spent" className="block text-xs font-medium text-fg">
                  Minimum total spent ({shopCurrency})
                </label>
                <input
                  id="segment-min-spent"
                  type="number"
                  min={0}
                  step="1"
                  value={minSpentMajor}
                  onChange={(e) => setMinSpentMajor(e.target.value)}
                  placeholder="Any"
                  className={`mt-1 ${inputCls}`}
                />
              </div>
            </div>

            <div className="rounded-[var(--radius-md)] border border-line bg-surface-subtle px-3 py-2 font-mono text-xs text-fg" data-testid="segment-query-preview">
              {formatSegmentQuery(currentCriteria)}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={previewLoading}
                  onClick={() => void fetchLivePreview(currentCriteria, true)}
                  data-testid="preview-segment-btn"
                >
                  <RefreshCw className={`size-3.5 ${previewLoading ? "animate-spin" : ""}`} aria-hidden />
                  {previewLoading ? "Refreshing…" : "Preview & refresh"}
                </Button>
                <Link
                  href={segmentCustomersPageHref(currentCriteria)}
                  className="inline-flex items-center gap-1 text-xs font-medium text-fg underline-offset-2 hover:underline"
                >
                  Open in Customers <ExternalLink className="size-3" aria-hidden />
                </Link>
                {refreshedAt && <span className="text-xs text-muted">Updated {refreshedAt}</span>}
              </div>

              <div className="flex items-center gap-2">
                {canSave ? (
                  <Button type="submit" variant="default" size="sm" disabled={saving} data-testid="save-segment-btn">
                    {saving ? "Saving…" : editingId ? "Update segment" : "Save segment"}
                  </Button>
                ) : (
                  <span className="text-xs text-muted">Sign in with a personal staff key to save segments.</span>
                )}
              </div>
            </div>
          </form>

          <div className="mt-4 border-t border-line pt-4" data-testid="segment-preview-results">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
                Matching customers ({previewMembers.length}
                {totalCustomers > 0 ? ` · ${Math.round((previewMembers.length / totalCustomers) * 100)}% of ${totalCustomers.toLocaleString("en-US")}` : ""})
              </h3>
            </div>
            {(preview.notice ?? poolNotice) && (
              <p className="mt-1 text-xs text-muted" data-testid="segment-preview-coverage">
                {preview.notice ?? poolNotice}
              </p>
            )}

            {previewError && (
              <div role="alert" className="mt-2 banner banner-err">
                {previewError}
              </div>
            )}

            {previewMembers.length === 0 ? (
              <div
                className="mt-3 rounded-[var(--radius-md)] border border-dashed border-line p-6 text-center"
                data-testid="segment-empty-results"
              >
                <Users className="mx-auto size-6 text-muted" aria-hidden />
                <p className="mt-1.5 text-sm font-medium text-fg">No customers match this segment</p>
                <p className="mt-0.5 text-xs text-muted">
                  Adjust the filters above or refresh membership after customer records change.
                </p>
              </div>
            ) : (
              <div className="mt-2 overflow-x-auto">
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
                    {previewMembers.slice(0, 25).map((c) => (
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
                          {formatMoney(c.totalSpentMinor ?? "0", c.currency ?? shopCurrency)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </section>
      )}

      <section className="rounded-[var(--radius-lg)] border border-line bg-surface" aria-labelledby="saved-segments-heading">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div>
            <h2 id="saved-segments-heading" className="text-sm font-semibold text-fg">
              Saved segments ({segments.length})
            </h2>
            <p className="text-xs text-muted">
              Saved to your staff preferences. Counts are worked out when the page loads or you refresh membership, over at most
              2,000 customers.
            </p>
            {poolNotice && (
              <p className="text-xs font-medium text-fg" data-testid="segments-coverage">
                {poolNotice}
              </p>
            )}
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
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm" data-testid="saved-segments-table">
              <thead>
                <tr className="border-b border-line bg-surface-subtle text-xs font-medium text-muted">
                  <th className="px-4 py-2">Segment</th>
                  <th className="px-3 py-2">Definition</th>
                  <th className="px-3 py-2 text-right">Members</th>
                  <th className="px-3 py-2 text-right">% of customers</th>
                  <th className="px-4 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {filteredSegments.map((seg) => {
                  const matched = evaluateSegmentMembers(pool.customers, seg.criteria, shopCurrency);
                  const pct = totalCustomers > 0 ? Math.round((matched.length / totalCustomers) * 100) : 0;
                  const active = editingId === seg.id && builderOpen;
                  return (
                    <tr key={seg.id} className={active ? "bg-surface-subtle" : "hover:bg-hover/40"}>
                      <td className="px-4 py-3">
                        <button
                          type="button"
                          onClick={() => openSegment(seg)}
                          className="text-left font-medium text-fg hover:underline"
                        >
                          {seg.name}
                        </button>
                      </td>
                      <td className="px-3 py-3 text-xs text-muted">
                        {summarizeSegmentCriteria(seg.criteria).join(" · ")}
                      </td>
                      <td className="px-3 py-3 text-right tabular-nums text-fg">{matched.length}</td>
                      <td className="px-3 py-3 text-right tabular-nums text-muted">{pct}%</td>
                      <td className="px-4 py-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <Button type="button" variant="secondary" size="sm" onClick={() => openSegment(seg)}>
                            Open
                          </Button>
                          {canSave && (
                            <Button
                              type="button"
                              variant="destructive-outline"
                              size="sm"
                              aria-label={`Delete ${seg.name}`}
                              disabled={saving}
                              onClick={() => void handleDelete(seg)}
                            >
                              <Trash2 className="size-3.5" aria-hidden />
                            </Button>
                          )}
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
            const count = evaluateSegmentMembers(pool.customers, tpl.criteria, shopCurrency).length;
            return (
              <div
                key={tpl.key}
                className="flex flex-col justify-between rounded-[var(--radius-md)] border border-line bg-surface-subtle p-3"
              >
                <div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-fg">{tpl.name}</span>
                    <PlainBadge label={`${count}`} tone="neutral" />
                  </div>
                  <p className="mt-1 text-xs text-muted">{tpl.description}</p>
                </div>
                <div className="mt-3">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => openNew({ name: tpl.name, criteria: tpl.criteria })}
                  >
                    Use template
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <div className="rounded-[var(--radius-md)] border border-line bg-surface-subtle px-3.5 py-2.5 text-xs text-muted">
        <strong className="text-fg">Storage scope note:</strong> Saved segments are persisted per staff principal using{" "}
        <code>cm__staff_preferences</code> (<code>{SEGMENTS_PREFERENCE_KEY}</code>). Org-wide shared segments across all staff require a dedicated{" "}
        <code>cm__customer_segments</code> table (proposed in the lane report).
      </div>
    </div>
  );
}
