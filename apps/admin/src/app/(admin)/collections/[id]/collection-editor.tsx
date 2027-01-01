"use client";

import Link from "next/link";
import { ImageIcon, RefreshCw, Upload } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { ContextualSaveBar } from "../../../../components/inv-ui/contextual-save-bar.tsx";
import { NoticeBanner } from "../../../../components/inv-ui/notices.tsx";
import { PageFrame } from "../../../../components/inv-ui/page-frame.tsx";
import { ProductThumb } from "../../../../components/inv-ui/product-thumb.tsx";
import { StatusBadge } from "../../../../components/inv-ui/status-badge.tsx";
import { btn, card, input, label } from "../../../../components/inv-ui/styles.ts";
import { useInvWrite } from "../../../../components/inv-ui/use-invwrite.ts";
import { callAdminApi } from "../../../../components/governed-notice.tsx";
import { RichTextEditor } from "../../../../components/ui/rich-text-editor.tsx";
import {
  collectionChannelSummary,
  collectionSaveScopeNote,
  commitDetailsToBase,
  diffCollectionDraft,
  draftFromCollection,
  draftsEqual,
  fromPublishDateInput,
  type CollectionDraft,
} from "../../../../lib/collection-save.ts";
import { formatMoney } from "../../../../lib/format.ts";
import type { CollectionProduct, CollectionSortOrder, CollectionView, PickerProduct } from "../../../../lib/inv/catalog.ts";
import { rowsToRuleSet } from "../../../../lib/inv/collection-rules.ts";
import { plural } from "../../../../lib/inv/format.ts";
import { CollectionProductsCard } from "./collection-products-card.tsx";
import { ConditionsCard } from "./conditions-card.tsx";
import { PRODUCT_STATUS_TONE, ProductPicker, productStatusLabel } from "./product-picker.tsx";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";

const SORT_OPTIONS: { value: CollectionSortOrder; label: string }[] = [
  { value: "manual", label: "Manually" },
  { value: "best_selling", label: "Best selling" },
  { value: "title", label: "Alphabetically: A-Z" },
  { value: "price", label: "Price: Low to high" },
  { value: "created", label: "Date: New to old" },
];

type PreviewProduct = {
  id: string;
  title: string;
  handle: string;
  status: string;
  imageUrl: string | null;
  minPriceMinor: string | null;
  maxPriceMinor: string | null;
  currency: string;
};

type PreviewState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; products: PreviewProduct[]; totalCount: number }
  | { kind: "error"; message: string };

const PREVIEW_STATUS_OPTIONS = [
  { value: "", label: "All statuses" },
  { value: "active", label: "Active" },
  { value: "draft", label: "Draft" },
  { value: "archived", label: "Archived" },
] as const;

function formatPriceRange(p: PreviewProduct): string {
  if (p.minPriceMinor === null) return "—";
  if (p.maxPriceMinor === null || p.minPriceMinor === p.maxPriceMinor) {
    return formatMoney(p.minPriceMinor, p.currency);
  }
  return `${formatMoney(p.minPriceMinor, p.currency)} – ${formatMoney(p.maxPriceMinor, p.currency)}`;
}

export function CollectionEditor({ collection, backHref = "/collections" }: { collection: CollectionView; backHref?: string }) {
  const router = useRouter();
  const { run, busy, notice, setNotice } = useInvWrite();
  const incoming = useMemo(() => draftFromCollection(collection), [collection]);
  const [lastIncoming, setLastIncoming] = useState<CollectionDraft>(incoming);
  const [base, setBase] = useState<CollectionDraft>(incoming);
  const [draft, setDraft] = useState<CollectionDraft>(incoming);
  const [partialFailure, setPartialFailure] = useState<{ error: string } | null>(null);

  if (lastIncoming !== incoming) {
    setLastIncoming(incoming);
    setBase(incoming);
    if (draftsEqual(draft, base) || notice?.kind === "conflict") {
      setDraft(incoming);
      setPartialFailure(null);
      if (notice?.kind === "conflict") setNotice(null);
    }
  }
  const saved = base;
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [uploadingImage, setUploadingImage] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const imageFileRef = useRef<HTMLInputElement | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);

  const version = useRef(collection.version);
  useEffect(() => {
    version.current = Math.max(version.current, collection.version);
  }, [collection.version]);

  const set = <K extends keyof CollectionDraft>(key: K, value: CollectionDraft[K]) => setDraft((d) => ({ ...d, [key]: value }));

  const { detailsChanged, rulesChanged, dirty } = diffCollectionDraft(draft, saved);

  // Live smart-collection rule preview with monotonic sequence guard so stale responses cannot overwrite newer conditions.
  const [previewStatus, setPreviewStatus] = useState<string>("");
  const [preview, setPreview] = useState<PreviewState>({ kind: "idle" });
  const previewSeqRef = useRef(0);

  const builtPreviewRules = useMemo(() => {
    if (draft.type !== "smart") return null;
    const built = rowsToRuleSet(draft.rows, draft.matchAll);
    return built.ok ? built.ruleSet : null;
  }, [draft.type, draft.rows, draft.matchAll]);

  const runPreview = useCallback(async (ruleSet: NonNullable<typeof builtPreviewRules>, statusFilter: string) => {
    const seq = ++previewSeqRef.current;
    setPreview({ kind: "loading" });
    const res = await callAdminApi<{ products: PreviewProduct[]; totalCount: number }>("/collections/preview-rules", {
      method: "POST",
      body: { ruleSet, ...(statusFilter ? { status: statusFilter } : {}), limit: 50 },
    });
    if (seq !== previewSeqRef.current) return;
    if (!res.ok || !res.data) {
      setPreview({ kind: "error", message: res.error ?? "We could not preview matching products." });
      return;
    }
    setPreview({ kind: "ready", products: res.data.products, totalCount: res.data.totalCount });
  }, []);

  useEffect(() => {
    if (!builtPreviewRules) {
      previewSeqRef.current += 1;
      // Clearing preview when switching to manual or when draft conditions are incomplete.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPreview({ kind: "idle" });
      return;
    }
    const timer = setTimeout(() => {
      void runPreview(builtPreviewRules, previewStatus);
    }, 150);
    return () => clearTimeout(timer);
  }, [builtPreviewRules, previewStatus, runPreview]);

  const discard = () => {
    setDraft(saved);
    setProblems({});
    setPartialFailure(null);
    setNotice(null);
  };

  const reloadFromServer = () => {
    setPartialFailure(null);
    setNotice(null);
    setProblems({});
    setDraft(incoming);
    setBase(incoming);
    router.refresh();
  };

  const save = useCallback(async () => {
    setProblems({});
    let ruleSet: ReturnType<typeof rowsToRuleSet> | null = null;
    if (rulesChanged && draft.type === "smart") {
      ruleSet = rowsToRuleSet(draft.rows, draft.matchAll);
      if (!ruleSet.ok) {
        setProblems(ruleSet.problems);
        setNotice({ kind: "error", message: ruleSet.message });
        return;
      }
    }
    const path = `/collections/${collection.id}`;
    let detailsJustSaved = false;
    if (detailsChanged) {
      const body: Record<string, unknown> = { expectedVersion: version.current };
      if (draft.title !== saved.title) body.title = draft.title.trim();
      if (draft.description !== saved.description) body.descriptionHtml = draft.description;
      if (draft.handle !== saved.handle) body.handle = draft.handle.trim();
      if (draft.sortOrder !== saved.sortOrder) body.sortOrder = draft.sortOrder;
      if (draft.seoTitle !== saved.seoTitle || draft.seoDescription !== saved.seoDescription) {
        body.seo = { title: draft.seoTitle.trim() || null, description: draft.seoDescription.trim() || null };
      }
      if (draft.imageUrl !== saved.imageUrl || draft.imageAlt !== saved.imageAlt) {
        body.image = draft.imageUrl.trim() ? { src: draft.imageUrl.trim(), altText: draft.imageAlt.trim() || null } : null;
      }
      if (draft.publishDate !== saved.publishDate) {
        body.publishDate = fromPublishDateInput(draft.publishDate);
      }
      const res = await run<{ version: number }>(path, { method: "PATCH", body });
      if (res.kind !== "ok") return;
      version.current = res.data.version;
      detailsJustSaved = true;
      // Advance committed metadata in `base` immediately so retry skips PATCH and Discard reverts only unsaved conditions.
      setBase((prev) => commitDetailsToBase(prev, draft));
    }
    if (rulesChanged) {
      const body = { expectedVersion: version.current, ruleSet: ruleSet && ruleSet.ok ? ruleSet.ruleSet : null };
      const res = await run<{ version: number }>(`${path}/rules`, { method: "PUT", body });
      if (res.kind !== "ok") {
        if (detailsJustSaved || partialFailure !== null) {
          const message =
            res.kind === "error"
              ? res.message
              : res.kind === "conflict"
                ? "This collection changed elsewhere before the conditions could save."
                : "Updating the conditions requires approval.";
          setPartialFailure({ error: message });
          setNotice(null);
        }
        return;
      }
      version.current = res.data.version;
    }
    setPartialFailure(null);
    setNotice({ kind: "ok", message: "Collection saved" });
  }, [collection.id, detailsChanged, draft, partialFailure, rulesChanged, run, saved, setNotice]);

  async function addProducts(products: PickerProduct[]) {
    for (const p of products) {
      const res = await run<{ version: number }>(`/collections/${collection.id}/products/${p.id}`, { method: "PUT", body: { expectedVersion: version.current } });
      if (res.kind !== "ok") return;
      version.current = res.data.version;
    }
    setPickerOpen(false);
    setNotice({ kind: "ok", message: products.length === 1 ? "Product added and saved immediately." : `${products.length} products added and saved immediately.` });
  }

  async function removeProduct(p: CollectionProduct) {
    const res = await run<{ version: number }>(`/collections/${collection.id}/products/${p.id}`, { method: "DELETE", body: { expectedVersion: version.current } });
    if (res.kind !== "ok") return;
    version.current = res.data.version;
    setNotice({ kind: "ok", message: "Product removed and saved immediately." });
  }

  async function moveProduct(p: CollectionProduct, newPosition: number) {
    const res = await run<{ version: number }>(`/collections/${collection.id}/reorder`, {
      method: "POST",
      body: { expectedVersion: version.current, moves: [{ id: p.id, newPosition }] },
    });
    if (res.kind !== "ok") return;
    version.current = res.data.version;
    setNotice({ kind: "ok", message: "Product order saved immediately." });
  }

  async function handleImageUpload(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploadingImage(true);
    setUploadError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/admin/media/upload", { method: "POST", body: form });
      const json = (await res.json().catch(() => null)) as { url?: string; error?: string } | null;
      if (!res.ok || !json?.url) {
        setUploadError(json?.error ?? `Could not upload ${file.name}.`);
        return;
      }
      setDraft((d) => ({ ...d, imageUrl: json.url!, imageAlt: d.imageAlt || d.title }));
    } catch {
      setUploadError("Could not reach media upload service.");
    } finally {
      setUploadingImage(false);
    }
  }

  const imagePreviewUrl = useMemo(() => {
    const trimmed = draft.imageUrl.trim();
    if (!trimmed) return "";
    const stripped = trimmed.replace(/^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?=\/)/i, "");
    return /^\/media\/(?:[\da-f-]{36}\/[\da-f-]{36}\.(?:png|jpg|webp|gif|avif)|demo\/[a-z0-9_-]{1,80}\/[a-z0-9_-]+\.(?:svg|jpg|png|webp))$/i.test(stripped) ? `/api${stripped}` : trimmed;
  }, [draft.imageUrl]);

  const channelInfo = useMemo(
    () => collectionChannelSummary(fromPublishDateInput(draft.publishDate)),
    [draft.publishDate],
  );

  const savedSmart = collection.kind === "smart";
  const manualSort = collection.sortOrder === "manual";
  const hint = savedSmart
    ? draft.type === "manual"
      ? "Save to make this a manual collection. Then you can add and remove products yourself."
      : rulesChanged
        ? "Preview above reflects your unsaved conditions. Click Save to update the saved collection membership."
        : "These products are added automatically from the conditions above."
    : draft.type === "smart"
      ? "Preview above reflects your draft conditions. Save to switch to a smart collection — products that do not match are removed."
      : !manualSort
        ? "Products are sorted automatically. Set the sort order to Manually to move them."
        : undefined;
  const existing = useMemo(() => new Set(collection.products.map((p) => p.id)), [collection.products]);
  const saveScopeNote = collectionSaveScopeNote({ savedSmart, partialFailure: partialFailure !== null });

  return (
    <PageFrame title={collection.title} back={{ href: backHref, label: "Collections" }}>
      <div className="space-y-4">
        {dirty && (
          <ContextualSaveBar
            message={partialFailure ? "Conditions not saved" : "Unsaved changes"}
            note={saveScopeNote}
            saveLabel={partialFailure ? "Retry conditions" : "Save"}
            onDiscard={discard}
            onSave={() => void save()}
            busy={busy}
          />
        )}
        {partialFailure ? (
          <div
            role="alert"
            data-testid="collection-partial-failure"
            className="flex flex-wrap items-start justify-between gap-3 rounded-[var(--radius-md)] border border-danger/30 bg-danger-soft px-4 py-3 text-sm text-danger"
          >
            <div className="min-w-0 flex-1 space-y-1">
              <p className="font-medium">Collection details were saved, but updating the conditions failed.</p>
              <p className="text-xs">
                {partialFailure.error} Your unsaved conditions are preserved below. Retry saves only the conditions; Discard reverts only the unsaved conditions and keeps your saved details.
              </p>
            </div>
            <div className="flex shrink-0 flex-wrap gap-2">
              <button type="button" onClick={() => void save()} disabled={busy} className={btn.primary}>
                Retry conditions
              </button>
              <button type="button" onClick={reloadFromServer} disabled={busy} className={btn.secondary}>
                Reload
              </button>
            </div>
          </div>
        ) : null}
        <NoticeBanner notice={notice} />

        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
          <div className="min-w-0 space-y-4">
            <section className={`${card} space-y-3 p-4`} aria-label="Collection details">
              <div>
                <label htmlFor="collection-title" className={label}>
                  Title
                </label>
                <input id="collection-title" value={draft.title} onChange={(e) => set("title", e.target.value)} className={input} />
              </div>
              <div>
                <label htmlFor="collection-description" className={label}>
                  Description
                </label>
                <div className="mt-1">
                  <RichTextEditor
                    id="collection-description"
                    value={draft.description}
                    onChange={(html) => set("description", html)}
                    placeholder="Describe this collection..."
                    ariaLabel="Description"
                  />
                </div>
              </div>
            </section>

            <section className={`${card} overflow-hidden`} aria-label="Products">
              <ConditionsCard
                type={draft.type}
                rows={draft.rows}
                matchAll={draft.matchAll}
                problems={problems}
                onType={(t) => set("type", t)}
                onRows={(rows) => set("rows", rows)}
                onMatchAll={(all) => set("matchAll", all)}
              />

              {draft.type === "smart" && (
                <div data-testid="collection-rules-preview" className="border-b border-line bg-surface-strong/20">
                  <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
                    <div>
                      <h3 className="text-sm font-semibold text-fg">
                        {rulesChanged ? "Matching products preview (unsaved)" : "Matching products preview"}
                      </h3>
                      <p className="text-xs text-muted">
                        {preview.kind === "ready"
                          ? `${plural(preview.totalCount, "matching product")}${preview.totalCount > preview.products.length ? `, showing the first ${preview.products.length}` : ""}`
                          : preview.kind === "loading"
                            ? "Evaluating conditions…"
                            : !builtPreviewRules
                              ? "Complete the conditions above to preview matching products."
                              : "Preview unavailable."}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <label htmlFor="preview-status-filter" className="sr-only">
                        Filter preview by product status
                      </label>
                      <NativeSelect
                        id="preview-status-filter"
                        aria-label="Filter preview by product status"
                        value={previewStatus}
                        onChange={(e) => setPreviewStatus(e.target.value)}
                        className={`${input} !w-auto min-w-[9rem]`}
                      >
                        {PREVIEW_STATUS_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </NativeSelect>
                      <button
                        type="button"
                        disabled={!builtPreviewRules || preview.kind === "loading"}
                        onClick={() => builtPreviewRules && void runPreview(builtPreviewRules, previewStatus)}
                        className={btn.secondary}
                      >
                        <RefreshCw className="size-3.5" aria-hidden />
                        Refresh preview
                      </button>
                    </div>
                  </div>
                  {preview.kind === "error" ? (
                    <div role="alert" className="mx-4 mb-3 flex items-center justify-between gap-2 rounded-[var(--radius-md)] border border-danger/30 bg-danger-soft px-3 py-2 text-xs text-danger">
                      <span>{preview.message}</span>
                      {builtPreviewRules ? (
                        <button type="button" onClick={() => void runPreview(builtPreviewRules, previewStatus)} className="font-medium underline underline-offset-2">
                          Retry preview
                        </button>
                      ) : null}
                    </div>
                  ) : preview.kind === "ready" && preview.products.length === 0 ? (
                    <p className="border-t border-line px-4 py-4 text-xs text-muted">No products match these conditions.</p>
                  ) : preview.kind === "ready" ? (
                    <ul aria-label="Matching products preview" className="divide-y divide-line border-t border-line">
                      {preview.products.map((p) => (
                        <li key={p.id} className="flex items-center gap-3 px-4 py-2">
                          <ProductThumb url={p.imageUrl} />
                          <Link href={`/products/${p.id}`} className="min-w-0 flex-1 truncate text-sm font-medium text-fg hover:underline">
                            {p.title}
                          </Link>
                          <span className="shrink-0 text-xs tabular-nums text-muted">{formatPriceRange(p)}</span>
                          <StatusBadge label={productStatusLabel(p.status)} tone={PRODUCT_STATUS_TONE[p.status as keyof typeof PRODUCT_STATUS_TONE] ?? "neutral"} />
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3">
                <label htmlFor="collection-sort" className="text-sm font-medium text-fg">
                  Sort
                </label>
                <NativeSelect
                  id="collection-sort"
                  value={draft.sortOrder}
                  onChange={(e) => set("sortOrder", e.target.value as CollectionSortOrder)}
                  className={`${input} !w-auto min-w-[12rem]`}
                >
                  {SORT_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              <CollectionProductsCard
                products={collection.products}
                total={collection.productsCount}
                smart={savedSmart}
                canReorder={manualSort}
                busy={busy}
                hint={hint}
                onAdd={() => {
                  setNotice(null);
                  setPickerOpen(true);
                }}
                onRemove={(p) => void removeProduct(p)}
                onMove={(p, to) => void moveProduct(p, to)}
              />
            </section>

            <section className={`${card} space-y-3 p-4`} aria-label="Search engine listing">
              <h3 className="text-sm font-semibold text-fg">Search engine listing</h3>
              <div className="rounded-[var(--radius-md)] border border-line bg-surface-strong/40 p-3">
                <p className="truncate text-sm font-medium text-info">{draft.seoTitle.trim() || draft.title || "Collection"}</p>
                <p className="truncate text-xs text-muted">/collections/{draft.handle}</p>
                <p className="mt-0.5 line-clamp-2 text-xs text-muted">{draft.seoDescription.trim() || "Add a description to see how it looks in search results."}</p>
              </div>
              <div>
                <label htmlFor="seo-title" className={label}>
                  Page title
                </label>
                <input id="seo-title" value={draft.seoTitle} onChange={(e) => set("seoTitle", e.target.value)} className={input} />
              </div>
              <div>
                <label htmlFor="seo-description" className={label}>
                  Meta description
                </label>
                <textarea id="seo-description" value={draft.seoDescription} onChange={(e) => set("seoDescription", e.target.value)} rows={3} className={input} />
              </div>
              <div>
                <label htmlFor="seo-handle" className={label}>
                  URL handle
                </label>
                <input id="seo-handle" value={draft.handle} onChange={(e) => set("handle", e.target.value)} className={input} />
              </div>
            </section>
          </div>

          <aside className="space-y-4">
            <section className={`${card} space-y-3 p-4`} aria-label="Publishing">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-fg">Publishing</h3>
                <StatusBadge
                  label={channelInfo.label}
                  tone={channelInfo.status === "scheduled" ? "info" : "success"}
                />
              </div>
              <div className="rounded-[var(--radius-md)] border border-line bg-surface-strong/30 px-3 py-2 text-xs">
                <div className="font-medium text-fg">Sales channels</div>
                <div className="mt-1 flex items-center justify-between text-muted">
                  <span>{channelInfo.channel}</span>
                  <span>{channelInfo.status === "scheduled" ? "Scheduled" : "Active"}</span>
                </div>
              </div>
              <div>
                <label htmlFor="collection-publish-date" className={label}>
                  Schedule availability (UTC)
                </label>
                <input
                  id="collection-publish-date"
                  type="datetime-local"
                  value={draft.publishDate}
                  onChange={(e) => set("publishDate", e.target.value)}
                  className={input}
                />
                <p className="mt-1 text-xs text-muted">
                  Leave empty to publish immediately. Set a future date to hide until then.
                </p>
                {draft.publishDate ? (
                  <button
                    type="button"
                    onClick={() => set("publishDate", "")}
                    className="mt-1.5 text-xs font-medium text-fg underline underline-offset-4"
                  >
                    Publish immediately
                  </button>
                ) : null}
              </div>
            </section>

            <section className={`${card} p-4`} aria-label="Collection image">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-fg">Image</h3>
                <input
                  ref={imageFileRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
                  onChange={(e) => void handleImageUpload(e)}
                  className="sr-only"
                  data-testid="collection-image-file"
                />
                <button
                  type="button"
                  disabled={uploadingImage}
                  onClick={() => imageFileRef.current?.click()}
                  className={btn.secondary}
                >
                  <Upload className="size-3.5" aria-hidden />
                  {uploadingImage ? "Uploading…" : "Upload image"}
                </button>
              </div>
              {uploadError ? (
                <div role="alert" className="mb-2 rounded-[var(--radius-sm)] border border-danger/30 bg-danger-soft px-2.5 py-1.5 text-xs text-danger">
                  {uploadError}
                </div>
              ) : null}
              {imagePreviewUrl ? (
                <figure>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={imagePreviewUrl} alt={draft.imageAlt} className="w-full rounded-[var(--radius-md)] border border-line object-cover" />
                </figure>
              ) : (
                <div className="flex h-28 items-center justify-center rounded-[var(--radius-md)] border border-dashed border-line-strong text-dim">
                  <ImageIcon className="size-6" aria-hidden />
                </div>
              )}
              <label htmlFor="collection-image-url" className={`${label} mt-3`}>Image address</label>
              <input id="collection-image-url" value={draft.imageUrl} onChange={(e) => set("imageUrl", e.target.value)} placeholder="https://" className={input} />
              {draft.imageUrl.trim() && !draft.imageUrl.trim().startsWith("https://") ? (
                <p className="mt-1 text-xs text-muted">
                  Collection images require an <code>https://</code> address when saving (configure HTTPS media storage or enter an <code>https://</code> URL).
                </p>
              ) : null}
              <label htmlFor="collection-image-alt" className={`${label} mt-3`}>Alt text</label>
              <input id="collection-image-alt" value={draft.imageAlt} onChange={(e) => set("imageAlt", e.target.value)} className={input} />
              {draft.imageUrl ? (
                <button type="button" onClick={() => setDraft((d) => ({ ...d, imageUrl: "", imageAlt: "" }))} className="mt-2 text-xs font-medium text-danger underline underline-offset-4">Remove image</button>
              ) : null}
            </section>

            <section className={`${card} space-y-1.5 p-4`} aria-label="Theme template">
              <h3 className="text-sm font-semibold text-fg">Theme template</h3>
              <div className="rounded-[var(--radius-md)] border border-line bg-surface-strong/30 px-3 py-2 text-xs text-fg">
                Default collection
              </div>
              <p className="text-xs text-muted">
                Custom collection template suffixes are not enabled on this store; the storefront renders the default collection template.
              </p>
            </section>
          </aside>
        </div>
      </div>

      <ProductPicker open={pickerOpen} existing={existing} busy={busy} notice={pickerOpen ? notice : null} onClose={() => setPickerOpen(false)} onAdd={addProducts} />
    </PageFrame>
  );
}
