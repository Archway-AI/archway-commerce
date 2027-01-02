"use client";

import { Fragment, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Image as ImageIcon, MoreHorizontal, Plus, Trash2, X } from "lucide-react";
import { callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { DetailLayout } from "../../../components/detail.tsx";
import { useRecordVersion } from "../../../components/record-version.tsx";
import { SaveBar } from "../../../components/save-bar.tsx";
import { Card } from "../../../components/ui.tsx";
import { ProductStatusBadge } from "../../../components/badges.tsx";
import { BUTTON_QUIET, Page } from "../../../components/page.tsx";
import { Badge } from "../../../components/ui/badge.tsx";
import { Button } from "../../../components/ui/button.tsx";
import { TaxonomyPicker, type TaxonomyCategory } from "../../../components/taxonomy-picker.tsx";
import { Combobox, MultiCombobox } from "../../../components/ui/combobox.tsx";
import { ConfirmDialog } from "../../../components/ui/dialog.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu.tsx";
import { Input, Label, Textarea } from "../../../components/ui/input.tsx";
import { MediaThumb, ProductMedia } from "./product-media.tsx";
import { ProductActivityDialog } from "./[id]/product-activity-dialog.tsx";
import {
  commitProductMedia,
  createMediaCommitQueue,
  mediaKindName,
  mediaPayload,
  mergePersistedMediaIds,
  mergeUploadedMediaIntoDraft,
  rebaseQueuedMediaList,
  uploadAndAttachMedia,
  uploadProblem,
  type MediaCommitOutcome,
  type MediaCommitResolution,
} from "../../../lib/media-list.ts";
import { RichTextEditor } from "../../../components/ui/rich-text-editor.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";
import { Switch } from "../../../components/ui/switch.tsx";
import type { ProductMediaItem, ProductOptionDetail, VariantDetail } from "../../../lib/engine-types.ts";
import { fractionDigitsForCurrency } from "../../../lib/format.ts";
import { taxCodePayload, taxCodeProblem } from "../../../lib/inv/tax-code.ts";
import { persistProductEdit } from "../../../lib/product-save.ts";
import {
  applyBulkVariantEditToRows,
  availableOf,
  blankVariantRow,
  filterVariantRows,
  generateVariantGrid,
  groupVariantRows,
  productCreateVariants,
  setAvailable,
  setLocationAvailable,
  setLocationOnHand,
  setOnHand,
  setQty,
  variantDetailToGridRow,
  type GridVariantRow,
  type OptionDef,
} from "../../../lib/variant-grid.ts";
import { NativeSelect } from "../../../components/ui/native-select.tsx";

export type { TaxonomyCategory };

export type LocationChoice = { id: string; name: string };

export type CollectionChoice = {
  id: string;
  title: string;
  kind?: string;
  version?: number;
};

export type InitialProductValues = {
  id?: string | undefined;
  title?: string | undefined;
  handle?: string | undefined;
  status?: "active" | "draft" | "archived" | "unlisted" | undefined;
  vendor?: string | undefined;
  productType?: string | undefined;
  tags?: string | undefined;
  description?: string | undefined;
  descriptionHtml?: string | undefined;
  categoryId?: string | undefined;
  seoTitle?: string | undefined;
  seoDescription?: string | undefined;
  version?: number | undefined;
  collections?: { id: string; title: string }[] | undefined;
  imageUrl?: string | undefined;
  media?: ProductMediaItem[] | undefined;
  options?: ProductOptionDetail[] | undefined;
};

type Status = "active" | "draft" | "archived" | "unlisted";
type Fields = {
  title: string;
  handle: string;
  status: Status;
  vendor: string;
  productType: string;
  tags: string;
  descriptionHtml: string;
  categoryId: string;
  seoTitle: string;
  seoDescription: string;
  taxCode: string;
};

const splitTags = (s: string) => s.split(",").map((t) => t.trim()).filter(Boolean);
const stripHtml = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

function initialOptionsFrom(
  initialOpts: ProductOptionDetail[] | undefined,
  variants: GridVariantRow[],
): OptionDef[] {
  if (initialOpts && initialOpts.length > 0) {
    const isSingleDefault =
      initialOpts.length === 1 &&
      initialOpts[0]!.name.toLowerCase() === "title" &&
      initialOpts[0]!.values.length === 1 &&
      /^default/i.test(initialOpts[0]!.values[0]!.name);
    if (isSingleDefault) return [];
    return initialOpts.map((o) => ({
      id: o.id,
      name: o.name,
      values: o.values.map((v) => v.name),
    }));
  }
  if (variants.length === 0) return [];
  const first = variants[0]!;
  if (variants.length === 1 && /^default/i.test(first.title)) return [];
  const byName = new Map<string, string[]>();
  for (const v of variants) {
    for (const pair of v.selectedOptions) {
      const list = byName.get(pair.name) ?? [];
      if (!list.some((x) => x.toLowerCase() === pair.value.toLowerCase())) list.push(pair.value);
      byName.set(pair.name, list);
    }
  }
  return [...byName.entries()].map(([name, values], i) => ({ id: `opt-${i}`, name, values }));
}

function Notice({ tone, children }: { tone: "warn" | "err" | "ok"; children: ReactNode }) {
  return <div role={tone === "err" ? "alert" : "status"} className={`banner banner-${tone}`}>{children}</div>;
}

function Money({
  label,
  ariaLabel,
  currency,
  value,
  onChange,
}: {
  label: string;
  ariaLabel: string;
  currency: string;
  value: string;
  onChange: (v: string) => void;
}) {
  return (
    <label className="block text-[13px] text-muted">
      {label}
      <span className="mt-1 flex h-8 items-center rounded-[var(--radius-sm)] border border-line-strong bg-bg focus-within:border-fg focus-within:ring-2 focus-within:ring-focus/25">
        <span className="pl-2.5 text-xs text-dim">{currency}</span>
        <input
          aria-label={ariaLabel}
          inputMode="decimal"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={fractionDigitsForCurrency(currency) === 0 ? "0" : "0.00"}
          className="h-full w-full bg-transparent px-2 py-1 text-[13px] text-fg outline-none"
        />
      </span>
    </label>
  );
}

/** Price, inventory and shipping fields for a single variant or the selected grid row. */
function VariantBlocks({
  row,
  currency,
  onChange,
  bare,
  mode,
  locations,
  mediaItems,
}: {
  row: GridVariantRow;
  currency: string;
  onChange: (patch: Partial<GridVariantRow>) => void;
  bare?: boolean;
  mode?: "create" | "edit" | undefined;
  /** The Add product page stocks each location; edit mode shows per-location levels when present. */
  locations?: readonly LocationChoice[] | undefined;
  /** Persisted product media available for variant image assignment. */
  mediaItems?: readonly ProductMediaItem[] | undefined;
}) {
  const price = Number(row.price);
  const cost = Number(row.cost);
  const hasCost = row.cost !== "" && Number.isFinite(cost) && row.price !== "" && Number.isFinite(price);
  const profit = hasCost ? price - cost : 0;
  const margin = hasCost && price > 0 ? (profit / price) * 100 : null;
  const assignableMedia = (mediaItems ?? []).filter((m): m is ProductMediaItem & { id: string } => Boolean(m.id));
  const assignedMedia = row.mediaId ? assignableMedia.find((m) => m.id === row.mediaId) : undefined;
  const locationLevels = row.locationLevels ?? [];
  const hasLocationLevels = mode !== "create" && locationLevels.length > 0;
  const wrap = (children: ReactNode) => (bare ? <div className="space-y-5">{children}</div> : <Card><div className="space-y-5">{children}</div></Card>);
  return wrap(
    <>
      {mediaItems && mediaItems.length > 0 && (
        <section className="space-y-2.5" data-testid="variant-media-picker">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[13px] font-semibold text-fg">Variant image</h3>
            {row.mediaId && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`Clear variant image for ${row.title}`}
                onClick={() => onChange({ mediaId: null })}
              >
                Use featured image
              </Button>
            )}
          </div>
          {assignableMedia.length === 0 ? (
            <p className="text-xs text-muted">Save the product first to assign images to individual variants.</p>
          ) : (
            <>
              <p className="text-xs text-muted">
                {assignedMedia
                  ? `Assigned: ${assignedMedia.alt || "Product image"}. Changes apply when you Save.`
                  : "Using product featured image. Pick an image below to assign it to this variant."}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {assignableMedia.map((m, idx) => {
                  const selected = row.mediaId === m.id;
                  const label = m.alt?.trim() || `${mediaKindName(m)} ${idx + 1}`;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      aria-label={`Assign ${mediaKindName(m)} ${label} to ${row.title}`}
                      aria-pressed={selected}
                      onClick={() => onChange({ mediaId: selected ? null : m.id })}
                      className={`relative size-14 cursor-pointer overflow-hidden rounded-[var(--radius-sm)] border bg-surface transition ${
                        selected ? "border-fg ring-2 ring-focus/40" : "border-line hover:border-line-strong"
                      }`}
                    >
                      <MediaThumb item={m} alt={label} />
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </section>
      )}
      <section className={mediaItems && mediaItems.length > 0 ? "space-y-3 border-t border-line pt-4" : "space-y-3"}>
        <h3 className="text-[13px] font-semibold text-fg">Price</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <Money label="Price" ariaLabel={`Price for ${row.title}`} currency={currency} value={row.price} onChange={(v) => onChange({ price: v })} />
          <Money label="Compare-at price" ariaLabel={`Compare-at price for ${row.title}`} currency={currency} value={row.compareAt} onChange={(v) => onChange({ compareAt: v })} />
          <Money label="Cost per item" ariaLabel={`Cost per item for ${row.title}`} currency={currency} value={row.cost} onChange={(v) => onChange({ cost: v })} />
          {hasCost && (
            <dl className="grid grid-cols-2 gap-3 text-[13px]" data-testid="profit-margin">
              <div><dt className="text-muted">Profit</dt><dd className="mt-1 py-1.5 text-fg">{currency} {profit.toFixed(fractionDigitsForCurrency(currency))}</dd></div>
              <div><dt className="text-muted">Margin</dt><dd className="mt-1 py-1.5 text-fg">{margin === null ? "No data" : `${margin.toFixed(1)}%`}</dd></div>
            </dl>
          )}
        </div>
      </section>
      <section className="space-y-3 border-t border-line pt-4">
        <h3 className="text-[13px] font-semibold text-fg">Inventory</h3>
        <div className="flex items-center gap-2">
          <Switch id={`tracked-${row.key}`} aria-label={`Track quantity for ${row.title}`} checked={row.tracked} onCheckedChange={(checked) => onChange({ tracked: checked })} />
          <label htmlFor={`tracked-${row.key}`} className="cursor-pointer text-[13px] text-fg">Track quantity</label>
        </div>
        {row.tracked && mode === "create" && locations && locations.length > 0 && (
          <div className="space-y-2" data-testid="quantity-by-location">
            <p className="text-[13px] text-muted">Quantity</p>
            {locations.map((l) => (
              <label key={l.id} className="flex items-center justify-between gap-3 text-[13px] text-fg">
                {l.name}
                <Input aria-label={`Quantity at ${l.name} for ${row.title}`} inputMode="numeric" value={row.qty[l.id] ?? ""} placeholder="0" onChange={(e) => onChange(setQty(row, l.id, e.target.value))} className="w-28" />
              </label>
            ))}
          </div>
        )}
        {row.tracked && hasLocationLevels && (
          <div className="space-y-2" data-testid="variant-location-inventory">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[13px] text-muted">
                Quantities by location — edits apply only to the location you change.
              </p>
              {row.id && (
                <Link
                  href={`/inventory/items/${row.id}`}
                  className="text-xs font-medium text-fg underline underline-offset-4 hover:text-muted"
                >
                  View inventory item
                </Link>
              )}
            </div>
            <div className="overflow-x-auto rounded-[var(--radius-md)] border border-line">
              <table className="w-full border-collapse text-left text-xs">
                <thead className="bg-surface-strong text-muted">
                  <tr>
                    <th className="px-2.5 py-1.5 font-medium">Location</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">Unavailable</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">Committed</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">Available</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">On hand</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {locationLevels.map((loc) => (
                    <tr key={loc.locationId}>
                      <td className="px-2.5 py-1.5 font-medium text-fg">
                        {loc.locationName}
                        {loc.isDefault && <span className="ml-1.5 text-[11px] font-normal text-muted">(Default)</span>}
                      </td>
                      <td className="px-2.5 py-1.5 text-right tabular-nums text-muted">{loc.unavailable}</td>
                      <td className="px-2.5 py-1.5 text-right tabular-nums text-muted">{loc.committed + loc.reserved}</td>
                      <td className="px-2.5 py-1.5 text-right">
                        <Input
                          aria-label={`Available at ${loc.locationName} for ${row.title}`}
                          inputMode="numeric"
                          value={loc.available ?? ""}
                          onChange={(e) => onChange(setLocationAvailable(row, loc.locationId, e.target.value))}
                          className="ml-auto h-7 w-20 text-right text-xs"
                        />
                      </td>
                      <td className="px-2.5 py-1.5 text-right">
                        <Input
                          aria-label={`On hand at ${loc.locationName} for ${row.title}`}
                          inputMode="numeric"
                          value={loc.onHand}
                          onChange={(e) => onChange(setLocationOnHand(row, loc.locationId, e.target.value))}
                          className="ml-auto h-7 w-20 text-right text-xs"
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          {row.tracked && mode !== "create" && !hasLocationLevels && (
            <>
              <label className="block text-[13px] text-muted">
                Available
                <Input aria-label={`Available for ${row.title}`} inputMode="numeric" value={availableOf(row) ?? ""} onChange={(e) => onChange(setAvailable(row, e.target.value))} className="mt-1" />
                {row.held > 0 && <span className="mt-1 block text-xs text-muted">{row.held} committed to orders or held in checkouts</span>}
              </label>
              <label className="block text-[13px] text-muted">
                Quantity on hand
                <Input aria-label={`On hand for ${row.title}`} inputMode="numeric" value={row.onHand} onChange={(e) => onChange(setOnHand(row, e.target.value))} className="mt-1" />
              </label>
            </>
          )}
          <label className="block text-[13px] text-muted">
            SKU (Stock Keeping Unit)
            <Input aria-label={`SKU for ${row.title}`} value={row.sku} onChange={(e) => onChange({ sku: e.target.value })} className="mt-1 font-mono" />
          </label>
          <label className="block text-[13px] text-muted">
            Barcode (ISBN, UPC, GTIN, etc.)
            <Input aria-label={`Barcode for ${row.title}`} value={row.barcode} onChange={(e) => onChange({ barcode: e.target.value })} className="mt-1 font-mono" />
          </label>
        </div>
        <div className="flex items-center gap-2">
          <Switch
            id={`oversell-${row.key}`}
            aria-label={`Sell when out of stock for ${row.title}`}
            checked={row.sellWhenOut}
            onCheckedChange={(checked) => onChange({ sellWhenOut: checked })}
          />
          <label htmlFor={`oversell-${row.key}`} className="cursor-pointer text-[13px] text-fg">
            Sell when out of stock
          </label>
        </div>
      </section>
      <section className="space-y-3 border-t border-line pt-4">
        <h3 className="text-[13px] font-semibold text-fg">Shipping</h3>
        <label className="block max-w-xs text-[13px] text-muted">
          Product weight
          <span className="mt-1 flex h-8 items-center rounded-[var(--radius-sm)] border border-line-strong bg-bg focus-within:border-fg focus-within:ring-2 focus-within:ring-focus/25">
            <input
              aria-label={`Shipping weight for ${row.title}`}
              inputMode="numeric"
              value={row.weight}
              onChange={(e) => onChange({ weight: e.target.value })}
              placeholder="0"
              className="h-full w-full bg-transparent px-2.5 py-1 text-[13px] text-fg outline-none"
            />
            <span className="pr-2.5 text-xs text-dim">g</span>
          </span>
        </label>
      </section>
    </>,
  );
}

export function ProductEditor({
  mode,
  initial,
  categories,
  categoryEditable = false,
  allCollections = [],
  vendorSuggestions = [],
  typeSuggestions = [],
  currency,
  initialVariants = [],
  locations = [],
  prevHref,
  nextHref,
}: {
  mode: "create" | "edit";
  initial?: InitialProductValues | undefined;
  initialVariants?: VariantDetail[] | undefined;
  /** The shop's active locations (the Add product page stocks each). */
  locations?: LocationChoice[] | undefined;
  categories: TaxonomyCategory[];
  categoryEditable?: boolean;
  allCollections?: CollectionChoice[] | undefined;
  vendorSuggestions?: readonly string[] | undefined;
  typeSuggestions?: readonly string[] | undefined;
  currency: string;
  prevHref?: string | undefined;
  nextHref?: string | undefined;
}) {
  const router = useRouter();

  const initialDescHtml =
    initial?.descriptionHtml && initial.descriptionHtml.trim()
      ? initial.descriptionHtml
      : initial?.description
        ? `<p>${initial.description}</p>`
        : "";

  const startFields: Fields = {
    title: initial?.title ?? "",
    handle: initial?.handle ?? "",
    status: initial?.status ?? "active",
    vendor: initial?.vendor ?? "",
    productType: initial?.productType ?? "",
    tags: initial?.tags ?? "",
    descriptionHtml: initialDescHtml,
    categoryId: initial?.categoryId ?? "",
    seoTitle: initial?.seoTitle ?? "",
    seoDescription: initial?.seoDescription ?? "",
    taxCode: "",
  };

  const initialMediaList: ProductMediaItem[] =
    initial?.media && initial.media.length > 0
      ? initial.media
      : initial?.imageUrl
        ? [{ url: initial.imageUrl, alt: initial.title ?? "" }]
        : [];

  const startRows = mode === "create" ? [blankVariantRow()] : initialVariants.map((v) => variantDetailToGridRow(v, currency));
  const startOptions = initialOptionsFrom(initial?.options, startRows);
  const manualCollections = allCollections.filter((c) => c.kind !== "smart");
  const editableIds = new Set(manualCollections.map((c) => c.id));
  const memberships = initial?.collections ?? [];
  const startCollectionIds = memberships.filter((c) => editableIds.has(c.id)).map((c) => c.id);
  const readOnlyCollections = memberships.filter((c) => !editableIds.has(c.id));

  const [f, setF] = useState<Fields>(startFields);
  const [saved, setSaved] = useState<Fields>(startFields);
  const [version, setVersion] = useRecordVersion(initial?.version ?? 1);
  const [mediaItems, setMediaItems] = useState<ProductMediaItem[]>(initialMediaList);
  const [savedMediaItems, setSavedMediaItems] = useState<ProductMediaItem[]>(initialMediaList);
  const mediaQueueRef = useRef<ReturnType<typeof createMediaCommitQueue> | null>(null);
  function getMediaQueue() {
    if (!mediaQueueRef.current) {
      mediaQueueRef.current = createMediaCommitQueue(savedMediaItems);
    }
    return mediaQueueRef.current;
  }
  const [uploading, setUploading] = useState(false);
  const [mediaPendingApproval, setMediaPendingApproval] = useState<{ requestId: string; reason: string } | null>(null);
  const [mediaUploadError, setMediaUploadError] = useState<string | null>(null);

  const [options, setOptions] = useState<OptionDef[]>(startOptions);
  const [savedOptions, setSavedOptions] = useState<OptionDef[]>(startOptions);
  const [optionDrafts, setOptionDrafts] = useState<Record<string, string>>({});
  const [rows, setRows] = useState<GridVariantRow[]>(startRows);
  const [savedRows, setSavedRows] = useState<GridVariantRow[]>(startRows);
  const [selectedKey, setSelectedKey] = useState<string>(startRows[0]?.key ?? "");
  const [checkedKeys, setCheckedKeys] = useState<Set<string>>(new Set());
  const [variantQuery, setVariantQuery] = useState("");
  const [variantOptionFilters, setVariantOptionFilters] = useState<Record<string, string>>({});
  const [variantGroupBy, setVariantGroupBy] = useState("");
  const gridLocationChoices =
    rows.flatMap((r) => r.locationLevels ?? []).length > 0
      ? [...new Map(rows.flatMap((r) => r.locationLevels ?? []).map((l) => [l.locationId, { id: l.locationId, name: l.locationName }])).values()]
      : locations;
  const [activeLocationId, setActiveLocationId] = useState<string>(gridLocationChoices[0]?.id ?? "");
  const [bulkField, setBulkField] = useState<"price" | "sku" | "onHand" | null>(null);
  const [bulkValue, setBulkValue] = useState("");

  const [collectionIds, setCollectionIds] = useState<string[]>(startCollectionIds);
  const [savedCollectionIds, setSavedCollectionIds] = useState<string[]>(startCollectionIds);
  const [collectionVersions, setCollectionVersions] = useState<Record<string, number>>(() =>
    Object.fromEntries(allCollections.map((c) => [c.id, c.version ?? 1])),
  );

  const dirty =
    mode === "edit" &&
    (JSON.stringify(f) !== JSON.stringify(saved) ||
      JSON.stringify(rows) !== JSON.stringify(savedRows) ||
      JSON.stringify(options) !== JSON.stringify(savedOptions) ||
      JSON.stringify([...collectionIds].sort()) !== JSON.stringify([...savedCollectionIds].sort()));

  const [busy, setBusy] = useState<string | null>(null);
  const [partialCreate, setPartialCreate] = useState<{ id: string; issues: string[] } | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [conflict, setConflict] = useState(false);
  const [confirming, setConfirming] = useState<"archive" | "delete" | null>(null);
  /** View activity: open or closed, and a key that grows on each open so the dialog reads the ledger again. */
  const [activityOpen, setActivityOpen] = useState(false);
  const [activityKey, setActivityKey] = useState(0);
  const [seoOpen, setSeoOpen] = useState(mode === "create");
  const [tagDraft, setTagDraft] = useState("");

  const set = <K extends keyof Fields>(k: K, v: Fields[K]) => setF((p) => ({ ...p, [k]: v }));
  const setRowByKey = (key: string, patch: Partial<GridVariantRow>) =>
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const tagList = splitTags(f.tags);

  function onTitle(next: string) {
    setF((p) => {
      const slug = next.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
      return { ...p, title: next, ...(mode === "create" && !p.handle && slug ? { handle: slug } : {}) };
    });
  }

  function addTag(raw: string) {
    const add = splitTags(raw);
    setTagDraft("");
    if (add.length === 0) return;
    const merged = [...tagList, ...add.filter((t) => !tagList.some((x) => x.toLowerCase() === t.toLowerCase()))];
    set("tags", merged.join(", "));
  }

  // ---- Media upload & removal ------------------------------------------------------------------
  function handleMediaChange(next: ProductMediaItem[]) {
    getMediaQueue().noteLocalChange();
    setMediaItems(next);
  }

  function applyMediaOutcome(
    outcome: MediaCommitOutcome,
    resolution: MediaCommitResolution,
    opts: { isUpload: boolean; beforeSaved: readonly ProductMediaItem[] },
  ) {
    setSavedMediaItems(outcome.savedItems);
    if (outcome.kind === "ok") {
      const validIds = new Set(outcome.savedItems.map((m) => m.id).filter((id): id is string => Boolean(id)));
      const prune = (list: GridVariantRow[]) =>
        list.map((r) => (r.mediaId && !validIds.has(r.mediaId) ? { ...r, mediaId: null } : r));
      setRows(prune);
      setSavedRows(prune);
    }

    if (outcome.kind === "pending") {
      // Keep pending approval requests visible independently of any later queued edits or no-ops.
      setMediaPendingApproval({ requestId: outcome.requestId, reason: outcome.reason });
      if (resolution.isLatest) {
        setMediaItems(outcome.items);
      } else if (opts.isUpload) {
        setMediaItems((prev) => mergeUploadedMediaIntoDraft(prev, opts.beforeSaved, outcome.savedItems));
      }
      return;
    }

    if (opts.isUpload && outcome.kind === "error") {
      // Surface upload failures independently so a queued caption save cannot hide why a file did not attach.
      setMediaUploadError(outcome.message);
      setFeedback((prev) => (prev?.kind === "ok" ? null : prev));
      if (resolution.isLatest) {
        setMediaItems(outcome.items);
      } else {
        setMediaItems((prev) => mergeUploadedMediaIntoDraft(prev, opts.beforeSaved, outcome.savedItems));
      }
      return;
    }

    if (!resolution.isLatest) {
      if (outcome.kind === "ok") {
        setMediaItems((prev) =>
          opts.isUpload
            ? mergeUploadedMediaIntoDraft(prev, opts.beforeSaved, outcome.savedItems)
            : mergePersistedMediaIds(prev, outcome.savedItems),
        );
        return;
      }
      // Keep the merchant's newer unblurred draft intact while still surfacing the earlier failure.
      if (!resolution.hasQueued) {
        setFeedback({ kind: "error", message: outcome.message });
      }
      return;
    }

    setMediaItems(outcome.items);
    if (outcome.kind === "error") {
      setFeedback({ kind: "error", message: outcome.message });
    } else {
      if (opts.isUpload) setMediaUploadError(null);
      setFeedback({ kind: "ok", message: outcome.message });
      if (mode === "edit") router.refresh();
    }
  }

  async function handleFileSelect(e: ChangeEvent<HTMLInputElement>) {
    const picked = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    if (picked.length === 0) return;
    const queue = getMediaQueue();
    const currentTitle = f.title;
    const createBaseline = mediaItems;
    setUploading(true);
    setMediaUploadError(null);
    setFeedback((prev) => (prev?.kind === "ok" ? null : prev));
    try {
      let beforeSaved: readonly ProductMediaItem[] = [];
      await queue.enqueue(
        async (latestSaved) => {
          beforeSaved = mode === "edit" ? latestSaved : createBaseline;
          return uploadAndAttachMedia({
            files: picked,
            savedItems: mode === "edit" ? latestSaved : createBaseline,
            title: currentTitle,
            mode,
            productId: initial?.id,
            api: callAdminApi,
            upload: async (file) => {
              const problem = uploadProblem(file);
              if (problem) return { ok: false, error: problem };
              const form = new FormData();
              form.set("file", file);
              form.set("alt", currentTitle || file.name);
              const res = await fetch("/api/admin/media/upload", { method: "POST", body: form });
              const json = (await res.json().catch(() => null)) as { url?: string; id?: string; error?: string; mimeType?: string } | null;
              if (!res.ok || !json?.url) {
                return { ok: false, error: json?.error ?? `Could not upload ${file.name}.` };
              }
              return { ok: true, fileId: json.id, url: json.url, mimeType: json.mimeType };
            },
          });
        },
        (outcome, resolution) => applyMediaOutcome(outcome, resolution, { isUpload: true, beforeSaved }),
        () => {
          setMediaUploadError("Could not upload media. Check your connection and try again.");
        },
      );
    } finally {
      setUploading(false);
    }
  }

  /** An add, move, removal or caption: a saved product saves its list now; a new product sends it with the first save. */
  async function commitMedia(list: ProductMediaItem[]) {
    const queue = getMediaQueue();
    if (mode !== "edit" || !initial?.id) {
      queue.setSaved(list);
      setSavedMediaItems(list);
      return;
    }
    const productId = initial.id;
    const currentTitle = f.title;
    const knownUrlsAtEnqueue = new Set([...mediaItems.map((m) => m.url), ...list.map((m) => m.url)]);
    await queue.enqueue(
      async (latestSaved) => {
        const rebased = rebaseQueuedMediaList(knownUrlsAtEnqueue, list, latestSaved);
        if (JSON.stringify(mediaPayload(rebased, currentTitle)) === JSON.stringify(mediaPayload(latestSaved, currentTitle))) {
          return null;
        }
        setFeedback(null);
        return commitProductMedia(callAdminApi, productId, rebased, latestSaved, currentTitle);
      },
      (outcome, resolution) => applyMediaOutcome(outcome, resolution, { isUpload: false, beforeSaved: outcome.savedItems }),
      (latestSaved, resolution) => {
        if (resolution.isLatest) {
          setMediaItems(latestSaved);
        }
        if (!resolution.hasQueued) {
          setFeedback({ kind: "error", message: "Could not confirm media changes. Check your connection and reload this product." });
        }
      },
    );
  }

  // ---- Option & Variant Grid Editor ------------------------------------------------------------
  function rebuildFromOptions(nextOptions: OptionDef[]) {
    setOptions(nextOptions);
    const hasValues = nextOptions.some((o) => o.name.trim() && o.values.length > 0);
    if (hasValues) {
      const nextGrid = generateVariantGrid(nextOptions, rows, rows[0]?.price || "0.00");
      setRows(nextGrid);
      setSelectedKey(nextGrid[0]?.key ?? "");
      setCheckedKeys(new Set());
    }
  }

  function addOption() {
    if (options.length >= 3) return;
    const defaults = ["Size", "Color", "Material"];
    const unused = defaults.find((d) => !options.some((o) => o.name.toLowerCase() === d.toLowerCase())) ?? `Option ${options.length + 1}`;
    const next: OptionDef = { id: `opt-${crypto.randomUUID().slice(0, 8)}`, name: unused, values: [] };
    setOptions((prev) => [...prev, next]);
  }

  function updateOptionName(id: string, name: string) {
    const next = options.map((o) => (o.id === id ? { ...o, name } : o));
    rebuildFromOptions(next);
  }

  function addOptionValues(id: string, raw: string) {
    const incoming = raw.split(",").map((s) => s.trim()).filter(Boolean);
    setOptionDrafts((d) => ({ ...d, [id]: "" }));
    if (incoming.length === 0) return;
    const next = options.map((o) => {
      if (o.id !== id) return o;
      const merged = [...o.values];
      for (const val of incoming) {
        if (!merged.some((x) => x.toLowerCase() === val.toLowerCase())) merged.push(val);
      }
      return { ...o, values: merged };
    });
    rebuildFromOptions(next);
  }

  function removeOptionValue(id: string, value: string) {
    const next = options.map((o) => (o.id === id ? { ...o, values: o.values.filter((v) => v !== value) } : o));
    rebuildFromOptions(next);
  }

  function removeOption(id: string) {
    const next = options.filter((o) => o.id !== id);
    if (next.length === 0) {
      setOptions([]);
      const first = rows[0];
      setRows(
        first
          ? [{ ...first, key: "title=default title", title: "Default Title", selectedOptions: [{ name: "Title", value: "Default Title" }] }]
          : [],
      );
      setCheckedKeys(new Set());
      return;
    }
    rebuildFromOptions(next);
  }

  function applyBulkVariantEdit() {
    if (!bulkField || bulkKeys.size === 0) return;
    const val = bulkValue.trim();
    if (!val) return;
    setRows((rs) =>
      applyBulkVariantEditToRows(rs, bulkKeys, {
        field: bulkField,
        value: val,
        createLocationId: mode === "create" ? locations[0]?.id : undefined,
        editLocationId: mode === "edit" ? (activeLocationId || gridLocationChoices[0]?.id) : undefined,
      }),
    );
    setBulkField(null);
    setBulkValue("");
  }

  // ---- Save ------------------------------------------------------------------------------------
  function discard() {
    setF(saved);
    setOptions(savedOptions);
    setRows(savedRows);
    setCollectionIds(savedCollectionIds);
    const queue = getMediaQueue();
    if (!queue.hasPending()) {
      setMediaItems(queue.getSaved());
    }
    setCheckedKeys(new Set());
    setBulkField(null);
  }

  function payloadOf(): Record<string, unknown> {
    return {
      title: f.title.trim(),
      handle: f.handle.trim().toLowerCase(),
      status: f.status,
      vendor: f.vendor.trim(),
      productType: f.productType.trim(),
      tags: tagList,
      descriptionHtml: f.descriptionHtml,
      ...(f.categoryId ? { categoryId: f.categoryId } : { categoryId: null }),
      seo: { title: f.seoTitle.trim() || null, description: f.seoDescription.trim() || null },
      // Create only: an existing product's tax code is saved from the Tax and shipping card below the editor.
      ...(mode === "create" ? { taxCode: taxCodePayload(f.taxCode) } : {}),
    };
  }

  async function attachProductDetails(productId: string) {
    const issues: string[] = [];
    async function attach(label: string, path: string, body?: unknown) {
      try {
        const result = await callAdminApi(path, { method: "PUT", body });
        if (result.pending) issues.push(`${label} needs approval.`);
        else if (!result.ok) issues.push(`${label} could not be saved. ${result.error ?? ""}`);
      } catch {
        issues.push(`${label} could not be confirmed. Check your connection.`);
      }
    }
    if (mediaItems.length) {
      await attach("Media", `/products/${productId}/media`, mediaPayload(mediaItems, f.title));
    }
    for (const colId of collectionIds) {
      const title = allCollections.find((collection) => collection.id === colId)?.title ?? colId;
      await attach(`Collection “${title}”`, `/collections/${colId}/products/${productId}?expectedVersion=${collectionVersions[colId] ?? 1}`);
    }
    return issues;
  }

  async function handleSave(e?: FormEvent) {
    e?.preventDefault();
    setFeedback(null);
    setConflict(false);
    if (!f.title.trim() || !f.handle.trim()) {
      setSeoOpen(true);
      setFeedback({ kind: "error", message: "Add a title and a URL handle." });
      return;
    }
    const badTaxCode = mode === "create" ? taxCodeProblem(f.taxCode) : null;
    if (badTaxCode) {
      setFeedback({ kind: "error", message: `Tax code: ${badTaxCode}` });
      return;
    }
    const payload = payloadOf();
    setBusy("save");
    try {
      if (mode === "create") {
        const bad = rows.find((r) => r.price !== "" && !(Number(r.price) >= 0));
        if (bad) { setFeedback({ kind: "error", message: `Enter a price for ${bad.title} as a number, like 19.99.` }); return; }
        const hasOptions = options.some((o) => o.name.trim() && o.values.length > 0);
        const res = await callAdminApi<{ id: string; legacyId: number; version: number }>("/products", {
          method: "POST",
          body: { ...payload, variants: productCreateVariants(rows, currency, hasOptions, locations) },
        });
        if (res.pending) {
          setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: "" });
        } else if (!res.ok || !res.data) {
          setFeedback({ kind: "error", message: res.error ?? "Could not create the product." });
        } else {
          const issues = await attachProductDetails(res.data.id);
          if (issues.length) {
            setPartialCreate({ id: res.data.id, issues });
            return;
          }
          router.push(`/products/${res.data.id}`);
          router.refresh();
        }
      } else if (initial?.id) {
        const outcome = await persistProductEdit(callAdminApi, {
          productId: initial.id,
          version,
          payload,
          currency,
          options,
          savedOptions,
          rows,
          savedRows,
          collectionIds,
          savedCollectionIds,
          collectionVersions,
        });
        setRows(outcome.rows);
        setSavedRows(outcome.savedRows);
        setSavedOptions(outcome.savedOptions);
        setSavedCollectionIds(outcome.savedCollectionIds);
        setCollectionVersions(outcome.collectionVersions);
        if (outcome.productSaved) {
          setVersion(outcome.version);
          setSaved(f);
        }

        if (outcome.pendingRequestId !== undefined) {
          setFeedback({ kind: "pending", requestId: outcome.pendingRequestId, reason: "" });
        } else if (outcome.conflict) {
          setConflict(true);
        } else if (!outcome.ok) {
          setFeedback({ kind: "error", message: outcome.error ?? "Could not save the product." });
        } else {
          setFeedback({ kind: "ok", message: "Saved product changes." });
          router.refresh();
        }
      }
    } catch {
      setFeedback({ kind: "error", message: "Could not confirm the save. Check your connection and review your products before trying again." });
    } finally {
      setBusy(null);
    }
  }

  async function handleArchive() {
    if (!initial?.id) return;
    setFeedback(null);
    setBusy("archive");
    try {
      const res = await callAdminApi<{ version: number }>(`/products/${initial.id}`, {
        method: "PATCH",
        body: { status: "archived", expectedVersion: version },
      });
      if (res.pending) setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: "" });
      else if (res.status === 409) setConflict(true);
      else if (!res.ok || !res.data) setFeedback({ kind: "error", message: res.error ?? "Could not archive the product." });
      else {
        setVersion(res.data.version);
        setF((p) => ({ ...p, status: "archived" }));
        setSaved((p) => ({ ...p, status: "archived" }));
        setFeedback({ kind: "ok", message: "Product archived." });
      }
    } catch {
      setFeedback({ kind: "error", message: "Could not confirm the archive. Check your connection and reload this product." });
    } finally {
      setConfirming(null);
      setBusy(null);
    }
  }

  async function handleDelete() {
    if (!initial?.id) return;
    setFeedback(null);
    setBusy("delete");
    try {
      const res = await callAdminApi(`/products/${initial.id}?expectedVersion=${version}`, { method: "DELETE" });
      if (res.pending) setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: "" });
      else if (res.status === 409) setConflict(true);
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Could not delete the product." });
      else {
        router.push("/products");
        router.refresh();
      }
    } catch {
      setFeedback({ kind: "error", message: "Could not confirm deletion. Check your connection and reload your products." });
    } finally {
      setConfirming(null);
      setBusy(null);
    }
  }

  const single = options.length === 0 && rows.length === 1 && /^default/i.test(rows[0]!.title);
  const visibleRows = single ? rows : filterVariantRows(rows, { query: variantQuery, optionValues: variantOptionFilters });
  const activeGroupBy = options.some((o) => o.name.trim().toLowerCase() === variantGroupBy.trim().toLowerCase()) ? variantGroupBy : "";
  const variantGroups = groupVariantRows(visibleRows, activeGroupBy);
  const hasVariantFilters = variantQuery.trim().length > 0 || Object.values(variantOptionFilters).some(Boolean);
  const picked = rows.find((r) => r.key === selectedKey) ?? visibleRows[0] ?? rows[0];
  const seoUrl = `/products/${f.handle || "product-handle"}`;
  const allVisibleChecked = visibleRows.length > 0 && visibleRows.every((r) => checkedKeys.has(r.key));
  // A bulk edit reaches only the checked rows the filters show; checked rows the filters hide keep their values and stay checked.
  const bulkKeys = new Set(visibleRows.filter((r) => checkedKeys.has(r.key)).map((r) => r.key));
  const hiddenChecked = checkedKeys.size - bulkKeys.size;
  const mediaById = new Map(mediaItems.filter((m): m is ProductMediaItem & { id: string } => Boolean(m.id)).map((m) => [m.id, m]));

  const vendorOptions = [...new Set([...vendorSuggestions, f.vendor].filter(Boolean))].sort().map((v) => ({ value: v, label: v }));
  const typeOptions = [...new Set([...typeSuggestions, f.productType].filter(Boolean))].sort().map((v) => ({ value: v, label: v }));

  const pendingNotice = (fb: ActionFeedback | null) =>
    fb?.kind === "pending" ? (
      <Notice tone="warn">
        <p className="font-medium text-fg">Needs approval from an owner</p>
        <p className="mt-0.5 text-xs text-muted">The change is waiting. It applies once an owner approves it.</p>
        {fb.requestId && (
          <Link href={`/approvals/${fb.requestId}`} className="mt-2 inline-block text-xs font-medium text-fg underline underline-offset-4">
            View approval request
          </Link>
        )}
      </Notice>
    ) : fb?.kind === "ok" ? (
      <Notice tone="ok"><p className="font-medium text-fg">{fb.message}</p></Notice>
    ) : fb?.kind === "error" ? (
      <Notice tone="err"><p className="font-medium">{fb.message}</p></Notice>
    ) : null;

  if (partialCreate) {
    return (
      <Page title="Product created" breadcrumb={[{ label: "Products", href: "/products" }]}>
        <Notice tone="err">
          <p>The product was created, but some changes are incomplete.</p>
          <ul>{partialCreate.issues.map((issue, index) => <li key={index}>{issue}</li>)}</ul>
          <Link className="underline" href={`/products/${partialCreate.id}`}>Open the product to review and finish setup</Link>
        </Notice>
      </Page>
    );
  }

  const body = (
    <>
      {mode === "edit" && (
        <SaveBar
          dirty={dirty}
          saving={busy === "save"}
          onSave={() => void handleSave()}
          onDiscard={discard}
          action="cm.product.update"
          note="Applies to product details, variants, and collections. Media saves immediately."
        />
      )}
      <ConfirmDialog
        open={confirming === "archive"}
        onOpenChange={(open) => { if (!open) setConfirming(null); }}
        title="Archive product?"
        description="The product stops selling and is hidden from the storefront. You can set it back to active later."
        confirmLabel="Archive"
        busy={busy === "archive"}
        onConfirm={() => void handleArchive()}
      />
      <ConfirmDialog
        open={confirming === "delete"}
        onOpenChange={(open) => { if (!open) setConfirming(null); }}
        title="Delete product?"
        description="This permanently deletes the product and its variants. This can't be undone."
        confirmLabel="Delete"
        danger
        busy={busy === "delete"}
        onConfirm={() => void handleDelete()}
      />

      <DetailLayout
        main={
          <>
            {conflict && (
              <Notice tone="err">
                <p className="font-medium">This product changed since you opened it</p>
                <Button type="button" variant="secondary" size="sm" onClick={() => window.location.reload()} className="mt-2">
                  Reload
                </Button>
              </Notice>
            )}
            {mediaPendingApproval && pendingNotice({ kind: "pending", ...mediaPendingApproval })}
            {mediaUploadError && <Notice tone="err"><p className="font-medium text-fg">{mediaUploadError}</p></Notice>}
            {pendingNotice(feedback)}

            <ProductMedia
              items={mediaItems}
              title={f.title}
              uploading={uploading}
              saveMode={mode === "edit" ? "immediate" : "deferred"}
              onFiles={(e) => void handleFileSelect(e)}
              onChange={handleMediaChange}
              onCommit={(list) => void commitMedia(list)}
              onError={(message) => setFeedback({ kind: "error", message })}
            />

            <form onSubmit={handleSave} className="space-y-5">
              <Card>
                <div className="space-y-4">
                  <div>
                    <Label htmlFor="product-title" className="text-[13px]">Title</Label>
                    <Input
                      id="product-title"
                      name="title"
                      required
                      value={f.title}
                      onChange={(e) => onTitle(e.target.value)}
                      placeholder="Short sleeve t-shirt"
                    />
                  </div>
                  <div>
                    <Label htmlFor="product-description" className="text-[13px]">Description</Label>
                    <RichTextEditor
                      id="product-description"
                      ariaLabel="Description"
                      value={f.descriptionHtml}
                      onChange={(html) => set("descriptionHtml", html)}
                    />
                  </div>
                </div>
              </Card>
            </form>

            {(mode === "create" || initial?.id) && (
              <>
                {mode === "create" && single && picked && (
                  <VariantBlocks mode="create" row={picked} currency={currency} locations={locations} mediaItems={mediaItems} onChange={(patch) => setRowByKey(picked.key, patch)} />
                )}
                <Card
                  title="Variants"
                  actions={
                    options.length < 3 ? (
                      <Button type="button" variant="ghost" size="sm" onClick={addOption}>
                        <Plus className="size-3.5" aria-hidden />
                        {options.length === 0 ? "Add options like size or color" : "Add another option"}
                      </Button>
                    ) : undefined
                  }
                >
                  <div className="space-y-4" data-testid="variants-editor">
                    {/* Option definitions editor */}
                    {options.length > 0 && (
                      <div className="space-y-3">
                        {options.map((opt, oi) => (
                          <div key={opt.id} className="rounded-[var(--radius-md)] border border-line bg-bg p-3 space-y-2">
                            <div className="flex items-end gap-2">
                              <div className="flex-1">
                                <Label htmlFor={`opt-name-${opt.id}`}>Option {oi + 1} name</Label>
                                <Input
                                  id={`opt-name-${opt.id}`}
                                  aria-label={`Option ${oi + 1} name`}
                                  value={opt.name}
                                  onChange={(e) => updateOptionName(opt.id, e.target.value)}
                                  placeholder="Size"
                                />
                              </div>
                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                aria-label={`Remove option ${opt.name || oi + 1}`}
                                onClick={() => removeOption(opt.id)}
                                className="text-muted hover:text-danger"
                              >
                                <Trash2 className="size-4" aria-hidden />
                              </Button>
                            </div>
                            <div>
                              <Label htmlFor={`opt-val-${opt.id}`}>Option values</Label>
                              <div className="flex flex-wrap items-center gap-1.5 mb-2">
                                {opt.values.map((val) => (
                                  <Badge key={val} variant="neutral" className="pr-1">
                                    <span>{val}</span>
                                    <button
                                      type="button"
                                      aria-label={`Remove value ${val}`}
                                      onClick={() => removeOptionValue(opt.id, val)}
                                      className="rounded-full p-0.5 hover:bg-hover cursor-pointer"
                                    >
                                      <X className="size-3" aria-hidden />
                                    </button>
                                  </Badge>
                                ))}
                              </div>
                              <div className="flex gap-1.5">
                                <Input
                                  id={`opt-val-${opt.id}`}
                                  aria-label={`Add value for ${opt.name || `Option ${oi + 1}`}`}
                                  value={optionDrafts[opt.id] ?? ""}
                                  placeholder="Type a value and press Enter (e.g. Small, Medium)"
                                  onChange={(e) => {
                                    const v = e.target.value;
                                    if (v.endsWith(",")) addOptionValues(opt.id, v);
                                    else setOptionDrafts((d) => ({ ...d, [opt.id]: v }));
                                  }}
                                  onKeyDown={(e) => {
                                    if (e.key === "Enter") {
                                      e.preventDefault();
                                      addOptionValues(opt.id, optionDrafts[opt.id] ?? "");
                                    }
                                  }}
                                />
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="sm"
                                  onClick={() => addOptionValues(opt.id, optionDrafts[opt.id] ?? "")}
                                >
                                  Add
                                </Button>
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Generated Variant Grid with filter/group controls + inline edit + bulk edit toolbar */}
                    {rows.length > 0 && !single && (
                      <div className="space-y-2">
                        <div className="flex flex-wrap items-center gap-2" data-testid="variant-controls">
                          <Input
                            aria-label="Filter variants"
                            value={variantQuery}
                            onChange={(e) => setVariantQuery(e.target.value)}
                            placeholder="Search variants or SKU"
                            className="h-7 w-44 text-xs"
                          />
                          {options
                            .filter((opt) => opt.name.trim() && opt.values.length > 0)
                            .map((opt) => (
                              <NativeSelect
                                key={opt.id}
                                aria-label={`Filter by ${opt.name}`}
                                value={variantOptionFilters[opt.name] ?? ""}
                                onChange={(e) =>
                                  setVariantOptionFilters((prev) => ({ ...prev, [opt.name]: e.target.value }))
                                }
                                className="h-7 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 text-xs text-fg"
                              >
                                <option value="">All {opt.name}</option>
                                {opt.values.map((val) => (
                                  <option key={val} value={val}>
                                    {val}
                                  </option>
                                ))}
                              </NativeSelect>
                            ))}
                          {options.some((opt) => opt.name.trim() && opt.values.length > 0) && (
                            <NativeSelect
                              aria-label="Group variants by"
                              value={activeGroupBy}
                              onChange={(e) => setVariantGroupBy(e.target.value)}
                              className="h-7 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 text-xs text-fg"
                            >
                              <option value="">Group by: None</option>
                              {options
                                .filter((opt) => opt.name.trim() && opt.values.length > 0)
                                .map((opt) => (
                                  <option key={opt.id} value={opt.name}>
                                    Group by: {opt.name}
                                  </option>
                                ))}
                            </NativeSelect>
                          )}
                          {mode === "edit" && gridLocationChoices.length > 1 && (
                            <NativeSelect
                              aria-label="Inventory location"
                              value={activeLocationId || gridLocationChoices[0]?.id || ""}
                              onChange={(e) => setActiveLocationId(e.target.value)}
                              className="h-7 rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2 text-xs text-fg"
                            >
                              {gridLocationChoices.map((loc) => (
                                <option key={loc.id} value={loc.id}>
                                  Stock at: {loc.name}
                                </option>
                              ))}
                            </NativeSelect>
                          )}
                          {hasVariantFilters && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setVariantQuery("");
                                setVariantOptionFilters({});
                              }}
                            >
                              Clear filters
                            </Button>
                          )}
                          <span className="ml-auto text-xs text-muted">
                            {visibleRows.length === rows.length
                              ? `${rows.length} variant${rows.length === 1 ? "" : "s"}`
                              : `Showing ${visibleRows.length} of ${rows.length}`}
                          </span>
                        </div>

                        {bulkKeys.size > 0 && (
                          <div
                            role="toolbar"
                            aria-label="Bulk edit variants"
                            className="flex flex-wrap items-center gap-2 rounded-[var(--radius-md)] border border-line bg-surface-strong px-3 py-1.5 text-xs"
                          >
                            <span className="font-medium text-fg">{bulkKeys.size} selected</span>
                            {hiddenChecked > 0 && <span className="text-muted">({hiddenChecked} hidden by filters, not edited)</span>}
                            <Button type="button" variant="secondary" size="sm" onClick={() => { setBulkField("price"); setBulkValue(rows[0]?.price ?? ""); }}>
                              Edit prices
                            </Button>
                            <Button type="button" variant="secondary" size="sm" onClick={() => { setBulkField("sku"); setBulkValue(""); }}>
                              Edit SKUs
                            </Button>
                            <Button type="button" variant="secondary" size="sm" onClick={() => { setBulkField("onHand"); setBulkValue("0"); }}>
                              Edit quantities
                            </Button>
                            {bulkField && (
                              <span className="flex items-center gap-1.5 ml-1">
                                <Input
                                  aria-label={`Bulk ${bulkField}`}
                                  autoFocus
                                  value={bulkValue}
                                  onChange={(e) => setBulkValue(e.target.value)}
                                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); applyBulkVariantEdit(); } }}
                                  placeholder={bulkField === "price" ? "29.99" : bulkField === "sku" ? "SKU-PREFIX" : "25"}
                                  className="h-7 w-32 text-xs"
                                />
                                <Button type="button" size="sm" onClick={applyBulkVariantEdit}>Apply</Button>
                                <Button type="button" variant="ghost" size="sm" onClick={() => setBulkField(null)}>Cancel</Button>
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={() => setCheckedKeys(new Set())}
                              className="ml-auto text-muted underline cursor-pointer"
                            >
                              Clear
                            </button>
                          </div>
                        )}

                        <div className="overflow-x-auto rounded-[var(--radius-md)] border border-line">
                          <table className="w-full text-left text-[13px]" data-testid="variant-grid">
                            <thead className="bg-surface-strong text-xs text-muted">
                              <tr>
                                <th className="w-8 px-2.5 py-1.5">
                                  <input
                                    type="checkbox"
                                    aria-label="Select all variants"
                                    checked={allVisibleChecked}
                                    onChange={() => {
                                      const next = new Set(checkedKeys);
                                      if (allVisibleChecked) {
                                        for (const r of visibleRows) next.delete(r.key);
                                      } else {
                                        for (const r of visibleRows) next.add(r.key);
                                      }
                                      setCheckedKeys(next);
                                    }}
                                  />
                                </th>
                                <th className="px-2.5 py-1.5 font-medium">Variant</th>
                                <th className="px-2.5 py-1.5 font-medium">Price ({currency})</th>
                                <th className="px-2.5 py-1.5 font-medium">Available</th>
                                <th className="px-2.5 py-1.5 font-medium">On hand</th>
                                <th className="px-2.5 py-1.5 font-medium">SKU</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-line">
                              {visibleRows.length === 0 ? (
                                <tr>
                                  <td colSpan={6} className="px-3 py-6 text-center text-xs text-muted">
                                    No variants match the current filters.
                                  </td>
                                </tr>
                              ) : (
                                variantGroups.map((group) => {
                                  const groupAllChecked =
                                    group.rows.length > 0 && group.rows.every((r) => checkedKeys.has(r.key));
                                  return (
                                    <Fragment key={group.groupValue || "__flat"}>
                                      {activeGroupBy && (
                                        <tr className="bg-surface-strong/60" data-testid="variant-group-row">
                                          <td className="px-2.5 py-1.5">
                                            <input
                                              type="checkbox"
                                              aria-label={`Select group ${group.groupValue}`}
                                              checked={groupAllChecked}
                                              onChange={() => {
                                                const next = new Set(checkedKeys);
                                                if (groupAllChecked) {
                                                  for (const r of group.rows) next.delete(r.key);
                                                } else {
                                                  for (const r of group.rows) next.add(r.key);
                                                }
                                                setCheckedKeys(next);
                                              }}
                                            />
                                          </td>
                                          <td colSpan={5} className="px-2.5 py-1.5 text-xs font-semibold text-fg">
                                            {activeGroupBy}: {group.groupValue}{" "}
                                            <span className="font-normal text-muted">
                                              ({group.rows.length} variant{group.rows.length === 1 ? "" : "s"})
                                            </span>
                                          </td>
                                        </tr>
                                      )}
                                      {group.rows.map((r) => {
                                        const assigned = r.mediaId ? mediaById.get(r.mediaId) : undefined;
                                        const isPicked = picked?.key === r.key;
                                        return (
                                          <tr key={r.key} className={isPicked ? "bg-hover/60" : ""}>
                                            <td className="px-2.5 py-1.5">
                                              <input
                                                type="checkbox"
                                                aria-label={`Select variant ${r.title}`}
                                                checked={checkedKeys.has(r.key)}
                                                onChange={() => {
                                                  const next = new Set(checkedKeys);
                                                  if (next.has(r.key)) next.delete(r.key);
                                                  else next.add(r.key);
                                                  setCheckedKeys(next);
                                                }}
                                              />
                                            </td>
                                            <td className="px-2.5 py-1.5">
                                              <div className="flex items-center gap-2">
                                                <button
                                                  type="button"
                                                  aria-label={`Variant image for ${r.title}`}
                                                  onClick={() => setSelectedKey(r.key)}
                                                  className="flex size-7 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-[var(--radius-sm)] border border-line bg-surface text-muted hover:border-line-strong"
                                                >
                                                  {assigned ? (
                                                    <MediaThumb item={assigned} alt={assigned.alt || r.title} />
                                                  ) : (
                                                    <ImageIcon className="size-3.5" aria-hidden />
                                                  )}
                                                </button>
                                                <button
                                                  type="button"
                                                  onClick={() => setSelectedKey(r.key)}
                                                  aria-pressed={isPicked}
                                                  className="font-medium text-fg hover:underline cursor-pointer text-left"
                                                >
                                                  {r.title}
                                                </button>
                                              </div>
                                            </td>
                                            <td className="px-2.5 py-1">
                                              <Input
                                                aria-label={`Grid price for ${r.title}`}
                                                inputMode="decimal"
                                                value={r.price}
                                                onChange={(e) => setRowByKey(r.key, { price: e.target.value })}
                                                className="h-7 w-24 text-xs"
                                              />
                                            </td>
                                            <td className="px-2.5 py-1">
                                              {mode === "create" ? (
                                                <span className="px-2 text-xs text-muted" aria-label={`Grid available for ${r.title}`}>
                                                  {Object.values(r.qty).reduce((n, v) => n + (Number(v) || 0), 0)}
                                                </span>
                                              ) : (() => {
                                                const locId = activeLocationId || r.locationLevels?.[0]?.locationId;
                                                const loc = locId ? r.locationLevels?.find((l) => l.locationId === locId) : undefined;
                                                return (
                                                  <Input
                                                    aria-label={`Grid available for ${r.title}`}
                                                    inputMode="numeric"
                                                    value={loc ? (loc.available ?? "") : (availableOf(r) ?? "")}
                                                    onChange={(e) =>
                                                      setRows((rs) =>
                                                        rs.map((x) =>
                                                          x.key === r.key
                                                            ? (loc ? setLocationAvailable(x, loc.locationId, e.target.value) : setAvailable(x, e.target.value))
                                                            : x,
                                                        ),
                                                      )
                                                    }
                                                    className="h-7 w-20 text-xs"
                                                  />
                                                );
                                              })()}
                                            </td>
                                            <td className="px-2.5 py-1">
                                              {mode === "edit" && (() => {
                                                const locId = activeLocationId || r.locationLevels?.[0]?.locationId;
                                                const loc = locId ? r.locationLevels?.find((l) => l.locationId === locId) : undefined;
                                                return (
                                                  <Input
                                                    aria-label={`Grid on hand for ${r.title}`}
                                                    inputMode="numeric"
                                                    value={loc ? loc.onHand : r.onHand}
                                                    onChange={(e) =>
                                                      setRows((rs) =>
                                                        rs.map((x) =>
                                                          x.key === r.key
                                                            ? (loc ? setLocationOnHand(x, loc.locationId, e.target.value) : setOnHand(x, e.target.value))
                                                            : x,
                                                        ),
                                                      )
                                                    }
                                                    className="h-7 w-20 text-xs"
                                                  />
                                                );
                                              })()}
                                            </td>
                                            <td className="px-2.5 py-1">
                                              <Input
                                                aria-label={`Grid SKU for ${r.title}`}
                                                value={r.sku}
                                                onChange={(e) => setRowByKey(r.key, { sku: e.target.value })}
                                                className="h-7 w-32 font-mono text-xs"
                                              />
                                            </td>
                                          </tr>
                                        );
                                      })}
                                    </Fragment>
                                  );
                                })
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}

                    {!single && picked && (
                      <div className="border-t border-line pt-4">
                        <p className="mb-3 text-[13px] font-semibold text-fg">Selected variant: {picked.title}</p>
                        <VariantBlocks
                          bare
                          mode={mode}
                          row={picked}
                          currency={currency}
                          locations={mode === "create" ? locations : undefined}
                          mediaItems={mediaItems}
                          onChange={(patch) => setRowByKey(picked.key, patch)}
                        />
                      </div>
                    )}
                  </div>
                </Card>

                {mode === "edit" && single && picked && (
                  <VariantBlocks mode="edit" row={picked} currency={currency} mediaItems={mediaItems} onChange={(patch) => setRowByKey(picked.key, patch)} />
                )}
              </>
            )}

            <Card
              title="Search engine listing"
              actions={
                <Button type="button" variant="ghost" size="sm" onClick={() => setSeoOpen((o) => !o)} aria-expanded={seoOpen}>
                  {seoOpen ? "Hide" : "Edit"}
                </Button>
              }
            >
              <div className="rounded-[var(--radius-md)] border border-line bg-bg p-3" data-testid="seo-preview">
                <p className="truncate text-[13px] font-medium text-info">{f.seoTitle || f.title || "Page title"}</p>
                <p className="truncate font-mono text-xs text-success">{seoUrl}</p>
                <p className="line-clamp-2 text-xs text-muted">
                  {f.seoDescription || stripHtml(f.descriptionHtml) || "Add a description to see how this page appears in search results."}
                </p>
              </div>
              {seoOpen && (
                <div className="mt-4 space-y-3">
                  <div>
                    <Label htmlFor="seo-title" className="text-[13px]">Page title</Label>
                    <Input id="seo-title" value={f.seoTitle} onChange={(e) => set("seoTitle", e.target.value)} />
                  </div>
                  <div>
                    <Label htmlFor="seo-description" className="text-[13px]">Meta description</Label>
                    <Textarea id="seo-description" rows={2} value={f.seoDescription} onChange={(e) => set("seoDescription", e.target.value)} />
                  </div>
                  <div>
                    <Label htmlFor="product-handle" className="text-[13px]">URL handle</Label>
                    <Input id="product-handle" name="handle" required value={f.handle} onChange={(e) => set("handle", e.target.value)} className="font-mono" />
                  </div>
                </div>
              )}
            </Card>
            {mode === "create" && (
              <div className="flex justify-end">
                <Button type="button" onClick={() => void handleSave()} disabled={busy !== null} data-archway-action="cm.product.create">
                  {busy === "save" ? "Saving..." : "Create product"}
                </Button>
              </div>
            )}
          </>
        }
        aside={
          <>
            <Card title="Status">
              <SimpleSelect
                id="product-status"
                name="status"
                ariaLabel="Status"
                value={f.status}
                onValueChange={(v) => set("status", v as Status)}
                options={[
                  { value: "active", label: "Active" },
                  { value: "draft", label: "Draft" },
                  { value: "unlisted", label: "Unlisted" },
                  { value: "archived", label: "Archived" },
                ]}
              />
            </Card>
            <Card title="Product organization">
              <div className="space-y-3">
                <div>
                  <Label htmlFor="product-category" className="text-[13px]">Category</Label>
                  <TaxonomyPicker
                    id="product-category"
                    disabled={!categoryEditable || busy !== null}
                    value={f.categoryId}
                    onChange={(v) => set("categoryId", v)}
                    categories={categories}
                  />
                  {mode === "edit" && f.categoryId !== (initial?.categoryId ?? "") && (
                    <p className="mt-1 text-xs text-muted">Save the product to update its category metafields. Saved values from other categories stay on this product.</p>
                  )}
                </div>
                <div>
                  <Label htmlFor="product-type" className="text-[13px]">Type</Label>
                  <Combobox
                    id="product-type"
                    ariaLabel="Product type"
                    value={f.productType}
                    onChange={(v) => set("productType", v)}
                    options={typeOptions}
                    placeholder="Select or add type"
                    searchPlaceholder="Search or type..."
                    allowCustom
                    allowClear
                  />
                </div>
                <div>
                  <Label htmlFor="product-vendor" className="text-[13px]">Vendor</Label>
                  <Combobox
                    id="product-vendor"
                    ariaLabel="Vendor"
                    value={f.vendor}
                    onChange={(v) => set("vendor", v)}
                    options={vendorOptions}
                    placeholder="Select or add vendor"
                    searchPlaceholder="Search or type..."
                    allowCustom
                    allowClear
                  />
                </div>
                {mode === "create" && (
                  <div>
                    <Label htmlFor="product-tax-code" className="text-[13px]">Tax code</Label>
                    <Input
                      id="product-tax-code"
                      value={f.taxCode}
                      onChange={(e) => set("taxCode", e.target.value)}
                      maxLength={64}
                      autoComplete="off"
                      spellCheck={false}
                      aria-invalid={taxCodeProblem(f.taxCode) ? true : undefined}
                    />
                    <p className="mt-1 text-xs text-muted">Leave empty to use the provider&apos;s default. Examples: Stripe Tax txcd_99999999, Avalara P0000000, Anrok product ID.</p>
                  </div>
                )}
                <div>
                  <Label htmlFor="product-collections" className="text-[13px]">Collections</Label>
                  <MultiCombobox
                    id="product-collections"
                    ariaLabel="Collections"
                    values={collectionIds}
                    onChange={setCollectionIds}
                    options={manualCollections.map((c) => ({ value: c.id, label: c.title }))}
                    placeholder="Add to collections"
                  />
                  {readOnlyCollections.map((collection) => (
                    <p key={collection.id} className="mt-2 break-words text-xs text-muted">
                      {allCollections.some((c) => c.id === collection.id && c.kind === "smart") ? "Smart collection" : "Collection"}{" · "}
                      <Link href={`/collections/${collection.id}`} className="text-fg underline">{collection.title}</Link>
                    </p>
                  ))}
                </div>
                <div>
                  <Label htmlFor="product-tags" className="text-[13px]">Tags</Label>
                  <Input
                    id="product-tags"
                    value={tagDraft}
                    placeholder="Add a tag"
                    onChange={(e) => (e.target.value.endsWith(",") ? addTag(e.target.value) : setTagDraft(e.target.value))}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        addTag(tagDraft);
                      }
                    }}
                    onBlur={() => addTag(tagDraft)}
                  />
                  {tagList.length > 0 && (
                    <ul className="mt-2 flex flex-wrap gap-1.5">
                      {tagList.map((t) => (
                        <li key={t}>
                          <Badge variant="neutral" className="pr-1">
                            <span>{t}</span>
                            <button
                              type="button"
                              aria-label={`Remove tag ${t}`}
                              onClick={() => set("tags", tagList.filter((x) => x !== t).join(", "))}
                              className="rounded-full p-0.5 hover:bg-hover cursor-pointer"
                            >
                              <X className="size-3" aria-hidden />
                            </button>
                          </Badge>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>
            </Card>
          </>
        }
      />
    </>
  );

  if (mode === "create") return body;
  return (
    <Page
      title={saved.title || "Product"}
      breadcrumb={[{ label: "Products", href: "/products" }]}
      badges={<ProductStatusBadge status={saved.status} />}
      secondary={[
        <MoreActions
          key="more"
          disabled={busy !== null}
          onArchive={() => setConfirming("archive")}
          onDelete={() => setConfirming("delete")}
          onViewActivity={() => {
            setActivityKey((k) => k + 1);
            setActivityOpen(true);
          }}
          archived={saved.status === "archived"}
        />,
      ]}
      prevHref={prevHref}
      nextHref={nextHref}
    >
      {body}
      {initial?.id && (
        <ProductActivityDialog key={activityKey} productId={initial.id} currency={currency} open={activityOpen} onClose={() => setActivityOpen(false)} />
      )}
    </Page>
  );
}

function MoreActions({
  disabled,
  archived,
  onArchive,
  onDelete,
  onViewActivity,
}: {
  disabled: boolean;
  archived: boolean;
  onArchive: () => void;
  onDelete: () => void;
  onViewActivity: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" disabled={disabled} className={BUTTON_QUIET}>
          More actions <MoreHorizontal className="size-3.5" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={onViewActivity}>View activity</DropdownMenuItem>
        {!archived && (
          <DropdownMenuItem disabled={disabled} data-archway-action="cm.product.update" onSelect={onArchive}>
            Archive product
          </DropdownMenuItem>
        )}
        <DropdownMenuItem disabled={disabled} destructive data-archway-action="cm.product.delete" onSelect={onDelete}>
          Delete product
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
