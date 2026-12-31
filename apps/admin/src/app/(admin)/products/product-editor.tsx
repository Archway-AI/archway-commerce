"use client";

import { Checkbox as SharedCheckbox, SidePanel } from "@archwayai/ui/ui";
import { Fragment, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronLeft, ChevronRight, Image as ImageIcon, MoreHorizontal, Plus, TriangleAlert, Trash2, X } from "lucide-react";
import { callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { DetailLayout } from "../../../components/detail.tsx";
import { useRecordVersion } from "../../../components/record-version.tsx";
import { useProductSettings, type Settings } from "./[id]/inv-cards.tsx";
import { DigitalAssetsCard } from "./[id]/digital-assets-card.tsx";
import { DuplicateAction } from "./[id]/duplicate-action.tsx";
import type { ProductChannel } from "../../../lib/channels.ts";
import { invRead, invWrite } from "../../../lib/inv/client.ts";
import type { AdminApiCaller } from "../../../lib/product-save.ts";
import { TitleSlot } from "../../../components/frame-page.tsx";
import { LeaveGuard, SaveBar } from "../../../components/save-bar.tsx";
import { Card } from "../../../components/ui.tsx";

import { catalogLink } from "@/lib/catalog-link.ts";
import { BUTTON_SECONDARY, Page } from "../../../components/page.tsx";
import { Badge } from "../../../components/ui/badge.tsx";
import { Button } from "../../../components/ui/button.tsx";
import { TaxonomyPicker, type TaxonomyCategory } from "../../../components/taxonomy-picker.tsx";
import { Combobox, MultiCombobox } from "../../../components/ui/combobox.tsx";
import { ConfirmDialog } from "../../../components/ui/dialog.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu.tsx";
import { Input, Label, Textarea } from "../../../components/ui/input.tsx";
import { MediaThumb, ProductMedia } from "./product-media.tsx";
import { ProductActivityDialog } from "./[id]/product-activity-dialog.tsx";
import { commitProductMedia, mediaKindName, mediaPayload, uploadAndAttachMedia, uploadProblem } from "../../../lib/media-list.ts";
import { RichTextEditor } from "../../../components/ui/rich-text-editor.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";
import { Switch } from "../../../components/ui/switch.tsx";
import type { ProductDetail, ProductMediaItem, ProductOptionDetail, VariantDetail } from "../../../lib/engine-types.ts";
import { fractionDigitsForCurrency, moneyProblem, PRICE_REQUIRED } from "../../../lib/format.ts";
import { taxCodePayload, taxCodeProblem } from "../../../lib/inv/tax-code.ts";
import { persistProductEdit, removedVariants } from "../../../lib/product-save.ts";
import {
  applyBulkVariantEditToRows,
  availableOf,
  blankVariantRow,
  filterVariantRows,
  generateVariantGrid,
  groupVariantRows,
  variantPriceProblem,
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
import { SelectField } from "@archwayai/ui/ui";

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
  unknown,
  ariaLabel,
  currency,
  value,
  onChange,
}: {
  label: string;
  unknown?: boolean | undefined;
  ariaLabel: string;
  currency: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const [edited, setEdited] = useState(false);
  const problem = unknown ? null : label === "Price" && !value.trim()
    ? PRICE_REQUIRED : moneyProblem(value, currency, true);
  return (
    <label className="block text-[13px] font-medium text-fg">
      {label}
      <span className={`mt-1 flex h-8 items-center overflow-hidden rounded-[var(--radius-sm)] border bg-bg focus-within:ring-2 focus-within:ring-focus/25 ${edited && problem ? "border-danger" : "border-line-strong focus-within:border-fg"}`}>
        <span className="shrink-0 pl-2.5 text-xs text-dim">{currency === "USD" ? "$" : currency}</span>
        <input
          disabled={unknown}
          aria-invalid={edited && !!problem}
          onInput={() => setEdited(true)}
          aria-label={ariaLabel}
          inputMode="decimal"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={unknown ? "Not known" : fractionDigitsForCurrency(currency) === 0 ? "0" : "0.00"}
          className="h-full min-w-0 w-full bg-transparent px-2 py-1 text-sm font-normal text-fg outline-none"
        />
      </span>
      {!edited && problem === PRICE_REQUIRED && <span className="text-xs">{PRICE_REQUIRED}</span>}
      {edited && problem && <span role="alert" className="text-danger">{label === "Price" && problem !== PRICE_REQUIRED && fractionDigitsForCurrency(currency) === 2
        ? `Enter a price with up to 2 decimal places. Use ${currency} 0 or more.`
        : problem}</span>}
    </label>
  );
}

function VariantPrice({ row, currency, onChange, panel = false }: {
  panel?: boolean;
  row: GridVariantRow;
  currency: string;
  onChange: (patch: Partial<GridVariantRow>) => void;
}) {
  const price = Number(row.price);
  const cost = Number(row.cost);
  const hasCost = row.cost !== "" && Number.isFinite(cost) && row.price !== "" && Number.isFinite(price);
  const profit = hasCost ? price - cost : 0;
  const margin = hasCost && price > 0 ? (profit / price) * 100 : null;
  return (
    <section className="space-y-3">
        {!panel && <h3 className="text-sm font-medium text-fg">Price</h3>}
        <div className={panel ? "grid gap-3" : "grid gap-3 sm:grid-cols-3"}>
          <Money unknown={row.unknown?.includes("priceMinor")} label="Price" ariaLabel={`Price for ${row.title}`} currency={currency} value={row.price} onChange={(v) => onChange({ price: v })} />
          <Money unknown={row.unknown?.includes("compareAtMinor")} label="Before price" ariaLabel={`Before price for ${row.title}`} currency={currency} value={row.compareAt} onChange={(v) => onChange({ compareAt: v })} />
          <Money unknown={row.unknown?.includes("costMinor")} label="Cost per item" ariaLabel={`Cost per item for ${row.title}`} currency={currency} value={row.cost} onChange={(v) => onChange({ cost: v })} />
          {hasCost ? (
            <dl className={panel ? "grid gap-2 text-[13px] [&_div]:flex [&_div]:justify-between" : "col-span-full flex flex-wrap gap-4 text-[13px] text-muted [&_div]:flex [&_div]:gap-1"} data-testid="profit-margin">
              <div><dt className="text-muted">Profit</dt><dd>{currency === "USD" ? "$" : currency + " "}{profit.toFixed(fractionDigitsForCurrency(currency))}</dd></div>
              <div><dt className="text-muted">Margin</dt><dd>{margin === null ? "—" : `${margin.toFixed(1)}%`}</dd></div>
            </dl>
          ) : <p className="text-xs text-muted">Profit — · Margin —</p>}
        </div>
    </section>
  );
}

/** Price, inventory and shipping fields for a single variant or the selected grid row. */
function ShippingWeight({ row, onChange }: { row: GridVariantRow; onChange: (value: string) => void }) {
  const [unit, setUnit] = useState("g");
  const [draft, setDraft] = useState<{ grams: string; kg: string }>();
  const known = !row.unknown?.includes("weightGrams");
  const valid = !row.weight || (/^\d+$/.test(row.weight) && Number.isSafeInteger(Number(row.weight)));
  const kg = draft?.grams === row.weight ? draft.kg : valid && row.weight ? String(Number(row.weight) / 1000) : row.weight;
  return <div className="flex items-end gap-3">
    <label className="grid gap-1.5 text-[13px] font-medium [&_input]:font-normal [&_input]:text-sm [&_button]:font-normal [&_button]:text-sm">Product weight
      <Input aria-label={`Shipping weight for ${row.title}`} inputMode="decimal" disabled={!known}
        aria-invalid={!valid} value={unit === "kg" ? kg : row.weight} onChange={e => {
          const raw = e.target.value;
          if (unit === "g") { setDraft(undefined); onChange(raw); return; }
          const [whole, fraction] = raw.split(".");
          const grams = raw && /^(?:\d+(?:\.\d{0,3})?|\.\d{1,3})$/.test(raw)
            ? (whole + (fraction ?? "").padEnd(3, "0")).replace(/^0+(?=\d)/, "") : raw;
          setDraft({ kg: raw, grams });
          onChange(grams);
        }} />
    </label>
    <div className="grid gap-1.5 text-[13px] font-medium [&_input]:font-normal [&_input]:text-sm [&_button]:font-normal [&_button]:text-sm">Unit
      <SimpleSelect ariaLabel="Unit" disabled={!known || !valid} value={unit} onValueChange={setUnit}
        options={["g", "kg"].map(value => ({ value, label: value }))} />
    </div>
    {!valid && <p role="alert" className="text-xs text-danger">Use whole grams or up to three decimal places in kg.</p>}
  </div>;
}

function VariantBlocks({
  row,
  currency,
  onChange,
  priceLayout,
  mode,
  locations,
  mediaItems,
}: {
  row: GridVariantRow;
  currency: string;
  onChange: (patch: Partial<GridVariantRow>) => void;
  priceLayout?: "panel" | "inline";
  mode?: "create" | "edit" | undefined;
  /** The Add product page stocks each location; edit mode shows per-location levels when present. */
  locations?: readonly LocationChoice[] | undefined;
  /** Persisted product media available for variant image assignment. */
  mediaItems?: readonly ProductMediaItem[] | undefined;
}) {
  const assignableMedia = (mediaItems ?? []).filter((m): m is ProductMediaItem & { id: string } => Boolean(m.id));
  const assignedMedia = row.mediaId ? assignableMedia.find((m) => m.id === row.mediaId) : undefined;
  const locationLevels = row.locationLevels ?? [];
  const hasLocationLevels = mode !== "create" && locationLevels.length > 0;
  const wrap = (children: ReactNode) => <div className="space-y-5">{children}</div>;
  return wrap(
    <>
      {priceLayout && <VariantPrice panel={priceLayout === "panel"} row={row} currency={currency} onChange={onChange} />}
      <Card><section aria-label="Inventory settings" className="space-y-3">
        <h3 className="text-sm font-medium text-fg">Inventory</h3>
        {row.tracked === undefined ? <p className="text-sm text-muted">Track quantity · Not known</p> :
        <div className="flex items-center gap-2">
          {priceLayout === "panel" ? (
            <SharedCheckbox id={`tracked-${row.key}`} aria-label={`Track quantity for ${row.title}`}
              checked={row.tracked} onCheckedChange={(checked) => onChange({ tracked: checked === true })} />
          ) : (
            <Switch id={`tracked-${row.key}`} aria-label={`Track quantity for ${row.title}`} checked={row.tracked} onCheckedChange={(checked) => onChange({ tracked: checked })} />
          )}
          <label htmlFor={`tracked-${row.key}`} className="cursor-pointer text-sm text-fg">Track quantity</label>
        </div>}
        {row.tracked && mode === "create" && locations && locations.length > 0 && (
          <div className="space-y-2" data-testid="quantity-by-location">
            <table className="w-full text-left text-[13px]">
              <thead className="text-muted">
                <tr><th scope="col">Location</th><th scope="col" className="text-right">Quantity</th></tr>
              </thead>
              <tbody className="divide-y divide-line">
                {locations.map(l => (
                  <tr key={l.id}>
                    <th scope="row" className="py-1 font-normal wrap-anywhere">{l.name}</th>
                    <td className="py-1">
                      <Input aria-label={`Quantity at ${l.name} for ${row.title}`} inputMode="numeric" value={row.qty[l.id] ?? ""} onChange={(e) => onChange(setQty(row, l.id, e.target.value))} className="ml-auto h-7 w-20 text-right tabular-nums" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {row.tracked !== false && hasLocationLevels && (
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
            {priceLayout === "panel" ? locationLevels.map(loc => (
              <div key={loc.locationId} className="space-y-2 border-t border-line pt-2 text-sm">
                <label className="grid gap-1">
                  In stock at {loc.locationName}
                  <Input aria-label={`In stock at ${loc.locationName} for ${row.title}`} inputMode="numeric"
                    value={loc.onHand} onChange={e => onChange(setLocationOnHand(row, loc.locationId, e.target.value))} />
                </label>
                <label className="grid gap-1">
                  Ready to sell
                  <Input aria-label={`Ready to sell at ${loc.locationName} for ${row.title}`} inputMode="numeric"
                    value={loc.available ?? ""} onChange={e => onChange(setLocationAvailable(row, loc.locationId, e.target.value))} />
                </label>
                <p className="text-xs text-muted">
                  Set aside {loc.unavailable} · For orders {loc.committed} · Held at checkout {loc.reserved}
                </p>
              </div>
            )) : (
            <div className="overflow-x-auto rounded-[var(--radius-md)] border border-line">
              <table className="w-full min-w-[32rem] border-collapse text-left text-xs">
                <thead className="bg-surface-strong text-muted">
                  <tr>
                    <th className="px-2.5 py-1.5 font-medium">Location</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">Set aside</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">For orders</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">Held at checkout</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">Ready to sell</th>
                    <th className="px-2.5 py-1.5 text-right font-medium">In stock</th>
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
                      <td className="px-2.5 py-1.5 text-right tabular-nums text-muted">{loc.committed}</td>
                      <td className="px-2.5 py-1.5 text-right tabular-nums text-muted">{loc.reserved}</td>
                      <td className="px-2.5 py-1.5 text-right">
                        <Input
                          aria-label={`Ready to sell at ${loc.locationName} for ${row.title}`}
                          inputMode="numeric"
                          value={loc.available ?? ""}
                          onChange={(e) => onChange(setLocationAvailable(row, loc.locationId, e.target.value))}
                          className="ml-auto h-7 w-20 text-right text-xs"
                        />
                      </td>
                      <td className="px-2.5 py-1.5 text-right">
                        <Input
                          aria-label={`In stock at ${loc.locationName} for ${row.title}`}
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
            )}
          </div>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
          {row.tracked !== false && !row.unknown?.includes("onHand") && mode !== "create" && !hasLocationLevels && (
            <>
              <label className="block text-[13px] font-medium text-fg">
                Ready to sell
                <Input aria-label={`Ready to sell for ${row.title}`} inputMode="numeric" value={availableOf(row) ?? ""} onChange={(e) => onChange(setAvailable(row, e.target.value))} className="mt-1" />
                {row.stockParts && <span className="mt-1 block text-xs text-muted">
                  For orders {row.stockParts.committed} · Held at checkout {row.stockParts.reserved} · Set aside {row.stockParts.unavailable}
                </span>}
              </label>
              <label className="block text-[13px] font-medium text-fg">
                In stock
                <Input aria-label={`In stock for ${row.title}`} inputMode="numeric" value={row.onHand} onChange={(e) => onChange(setOnHand(row, e.target.value))} className="mt-1" />
              </label>
            </>
          )}
          <label className="block text-[13px] font-medium text-fg">
            SKU (Stock Keeping Unit)
            <Input disabled={row.unknown?.includes("sku")} aria-label={`SKU for ${row.title}`} value={row.sku} onChange={(e) => onChange({ sku: e.target.value })} className="mt-1 font-mono" />
          </label>
          <label className="block text-[13px] font-medium text-fg">
            Barcode (ISBN, UPC, GTIN, etc.)
            <Input disabled={row.unknown?.includes("barcode")} placeholder={row.unknown?.includes("barcode") ? "Not known" : undefined} aria-label={`Barcode for ${row.title}`} value={row.barcode} onChange={(e) => onChange({ barcode: e.target.value })} className="mt-1 font-mono" />
          </label>
        </div>
        {row.sellWhenOut === undefined ? <p className="text-sm text-muted">Selling when out of stock · Not known</p> :
        <div className="flex items-center gap-2">
          <SharedCheckbox
            id={`oversell-${row.key}`}
            aria-label={`Sell when out of stock for ${row.title}`}
            checked={row.sellWhenOut}
            onCheckedChange={(checked) => onChange({ sellWhenOut: checked === true })}
          />
          <label htmlFor={`oversell-${row.key}`} className="cursor-pointer text-sm text-fg">
            Sell when out of stock
          </label>
        </div>}
      </section></Card>
      <Card><section className="space-y-3">
        <h3 className="text-sm font-medium text-fg">Shipping</h3>
        <ShippingWeight key={row.key} row={row} onChange={weight => onChange({ weight })} />
      </section></Card>
      {mediaItems && mediaItems.length > 0 && (
        <section className="space-y-2.5" data-testid="variant-media-picker">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-medium text-fg">Variant image</h3>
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
    </>,
  );
}

const productWrite: AdminApiCaller = async <T,>(path: string, init: Parameters<AdminApiCaller>[1]) => {
  if (!path.startsWith("/variants/")) return callAdminApi<T>(path, init);
  const result = await invWrite<T>(path, init);
  return {
    ok: result.kind === "ok", data: result.kind === "ok" ? result.data : null,
    status: result.kind === "conflict" ? 409 : result.kind === "ok" ? 200 : result.kind === "pending" ? 202 : 400,
    pending: result.kind === "pending" ? result : null,
    error: "message" in result ? result.message : null,
  };
};

export function ProductEditor({
  settings, channels, storeHost, canPublish = false,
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
  settings?: Settings | undefined;
  channels?: ProductChannel[] | undefined;
  canPublish?: boolean;
  storeHost?: string | null;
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
  const [uploading, setUploading] = useState(false);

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

  const setRowByKey = (key: string, patch: Partial<GridVariantRow>) =>
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const extra = useProductSettings(settings, rows, channels, canPublish, f.categoryId, setRowByKey);
  const [tagDraft, setTagDraft] = useState("");
  const [digitalDirty, setDigitalDirty] = useState(false);
  const [mediaDirty, setMediaDirty] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const [refreshFrom, setRefreshFrom] = useState<InitialProductValues | undefined>();
  const [progress, setProgress] = useState("");
  const variantsDirty = JSON.stringify(rows) !== JSON.stringify(savedRows) ||
    JSON.stringify(options) !== JSON.stringify(savedOptions);
  const detailsDirty =
    (bulkValue !== "" || tagDraft !== "" || Object.values(optionDrafts).some(Boolean) ||
      JSON.stringify(f) !== JSON.stringify(saved) ||
      variantsDirty ||
      JSON.stringify([...collectionIds].sort()) !== JSON.stringify([...savedCollectionIds].sort()));

  const dirty = detailsDirty || extra.dirty;
  // Settings target the saved variants and category. Save dependent edits together.
  const independentDrafts = detailsDirty && extra.dirty && !variantsDirty && f.categoryId === saved.categoryId;
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [conflict, setConflict] = useState(false);
  const [confirming, setConfirming] = useState<"archive" | "delete" | "remove" | "variant" | null>(null);
  const removedRows = mode === "edit" ? removedVariants(savedRows, rows) : [];
  const removed = removedRows.length;
  /** View activity: open or closed, and a key that grows on each open so the dialog reads the ledger again. */
  const [duplicating, setDuplicating] = useState(false);
  const [activityOpen, setActivityOpen] = useState(false);
  const [activityKey, setActivityKey] = useState(0);
  const [variantDraft, setVariantDraft] = useState<GridVariantRow | null>(null);
  const [digitalOpen, setDigitalOpen] = useState(false);
  const [organizing, setOrganizing] = useState(false);
  const [editingOptions, setEditingOptions] = useState(false);
  const [seoOpen, setSeoOpen] = useState(mode === "create");
  if (refreshFrom && initial && initial !== refreshFrom) {
    setRefreshFrom(undefined);
    if (!dirty) {
      setF(startFields);
      setSaved(startFields);
      setRows(startRows);
      setSavedRows(startRows);
      setOptions(startOptions);
      setSavedOptions(startOptions);
      setCollectionIds(startCollectionIds);
      setSavedCollectionIds(startCollectionIds);
      setCollectionVersions(Object.fromEntries(allCollections.map(c => [c.id, c.version ?? 1])));
      extra.reset(settings, channels);
    }
  }

  const set = <K extends keyof Fields>(k: K, v: Fields[K]) => setF((p) => ({ ...p, [k]: v }));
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
  function applyMediaOutcome(outcome: Awaited<ReturnType<typeof commitProductMedia>>) {
    setMediaItems(outcome.items);
    setSavedMediaItems(outcome.savedItems);
    if (outcome.kind === "ok") {
      const validIds = new Set(outcome.savedItems.map((m) => m.id).filter((id): id is string => Boolean(id)));
      const prune = (list: GridVariantRow[]) =>
        list.map((r) => (r.mediaId && !validIds.has(r.mediaId) ? { ...r, mediaId: null } : r));
      setRows(prune);
      setSavedRows(prune);
    }
    if (outcome.kind === "pending") {
      setFeedback({ kind: "pending", requestId: outcome.requestId, reason: outcome.reason });
    } else if (outcome.kind === "error") {
      setFeedback({ kind: "error", message: outcome.message });
    } else {
      setFeedback({ kind: "ok", message: outcome.message });
      if (mode === "edit") router.refresh();
    }
  }

  async function handleFileSelect(e: ChangeEvent<HTMLInputElement>) {
    const picked = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = "";
    if (picked.length === 0) return;
    setUploading(true);
    setFeedback(null);
    try {
      const outcome = await uploadAndAttachMedia({
        files: picked,
        savedItems: mode === "edit" ? savedMediaItems : mediaItems,
        title: f.title,
        mode,
        productId: initial?.id,
        api: callAdminApi,
        upload: async (file) => {
          const problem = uploadProblem(file);
          if (problem) return { ok: false, error: problem };
          const form = new FormData();
          form.set("file", file);
          form.set("alt", f.title || file.name);
          const res = await fetch("/api/admin/media/upload", { method: "POST", body: form });
          const json = (await res.json().catch(() => null)) as { url?: string; id?: string; error?: string; mimeType?: string } | null;
          if (!res.ok || !json?.url) {
            return { ok: false, error: json?.error ?? `Could not upload ${file.name}.` };
          }
          return { ok: true, fileId: json.id, url: json.url, mimeType: json.mimeType };
        },
      });
      applyMediaOutcome(outcome);
    } finally {
      setUploading(false);
    }
  }

  /** An add, move, removal or caption: a saved product saves its list now; a new product sends it with the first save. */
  async function commitMedia(list: ProductMediaItem[]) {
    if (mode !== "edit" || !initial?.id) {
      setSavedMediaItems(list);
      return;
    }
    if (JSON.stringify(mediaPayload(list, f.title)) === JSON.stringify(mediaPayload(savedMediaItems, f.title))) {
      return;
    }
    setFeedback(null);
    setUploading(true);
    try {
      const outcome = await commitProductMedia(callAdminApi, initial.id, list, savedMediaItems, f.title);
      applyMediaOutcome(outcome);
    } finally {
      setUploading(false);
    }
  }

  // ---- Option & Variant Grid Editor ------------------------------------------------------------
  function rebuildFromOptions(nextOptions: OptionDef[]) {
    setOptions(nextOptions);
    const hasValues = nextOptions.some((o) => o.name.trim() && o.values.length > 0);
    if (hasValues) {
      const nextGrid = generateVariantGrid(nextOptions, rows, rows[0]?.price ?? "");
      setRows(nextGrid);
      setSelectedKey(nextGrid[0]?.key ?? "");
      setCheckedKeys(new Set());
    }
  }

  function addOption() {
    if (options.length >= 3) return;
    if (mode === "edit") setEditingOptions(true);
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
  function discard(keepSettings = false) {
    setConflict(false);
    if (!keepSettings) extra.reset();
    setProgress("");
    setBulkValue("");
    setOptionDrafts({});
    setTagDraft("");
    setDigitalDirty(false);
    setMediaDirty(false);
    setResetKey(key => key + 1);
    setF(saved);
    setOptions(savedOptions);
    setRows(savedRows);
    setCollectionIds(savedCollectionIds);
    setMediaItems(savedMediaItems);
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

  async function syncCollectionsForNewProduct(productId: string) {
    const nextVersions = { ...collectionVersions };
    for (const colId of collectionIds) {
      const colRes = await callAdminApi<{ version?: number }>(
        `/collections/${colId}/products/${productId}?expectedVersion=${nextVersions[colId] ?? 1}`,
        { method: "PUT" },
      );
      if (colRes.ok && typeof colRes.data?.version === "number") {
        nextVersions[colId] = colRes.data.version;
      }
    }
    setCollectionVersions(nextVersions);
  }

  function finishSave(completed: string[], problem: {
    part: string; error?: string | undefined; conflict?: boolean | undefined; pending?: string | undefined;
  } | null) {
    if (problem) {
      const done = completed.length ? `Saved: ${completed.join(", ")}.` : "No changes saved.";
      setProgress(`${problem.part} not saved. ${done} Remaining changes are still drafts.`);
      if (problem.pending !== undefined) setFeedback({ kind: "pending", requestId: problem.pending, reason: problem.error ?? "" });
      else if (problem.conflict) {
        setConflict(true);
        if (problem.error) setProgress(previous => previous + " " + problem.error);
      } else setFeedback({ kind: "error", message: problem.error ?? "Could not save changes." });
      if (completed.length) router.refresh();
    } else {
      setFeedback({ kind: "ok", message: extra.pendingHidden ? "Visible changes saved. Edits in other categories are still drafts." : "Changes saved." });
      setRefreshFrom(initial);
      router.refresh();
    }
  }

  async function saveSettings(currentVersion: number, currentRows: GridVariantRow[], completed: string[]) {
    const problem = await extra.save(currentVersion, currentRows, completed, setVersion, synced => {
      setRows(synced);
      setSavedRows(synced);
    });
    finishSave(completed, problem);
  }

  async function saveSettingsOnly() {
    if (busy || !independentDrafts) return;
    setBusy("save");
    setFeedback(null);
    setProgress("");
    setConflict(false);
    try {
      await saveSettings(version, rows, []);
    } finally {
      setBusy(null);
    }
  }

  async function handleSave(e?: FormEvent, confirmedRemoval = false, detailsOnly = false) {
    e?.preventDefault();
    if (busy) return;
    setFeedback(null);
    setConflict(false);
    if (!f.title.trim() || !f.handle.trim()) {
      setSeoOpen(true);
      setFeedback({ kind: "error", message: "Add a title and a web address." });
      return;
    }
    const badTaxCode = mode === "create" ? taxCodeProblem(f.taxCode) : null;
    if (badTaxCode) {
      setFeedback({ kind: "error", message: `Tax code: ${badTaxCode}` });
      return;
    }
    setProgress("");
    if (bulkValue || tagDraft.trim() || Object.values(optionDrafts).some(Boolean)) {
      setFeedback({ kind: "error", message: "Apply or clear the unfinished tag, option or bulk edit before saving." });
      return;
    }
    const invalid = rows.find(row => row.weight && (!/^\d+$/.test(row.weight) || !Number.isSafeInteger(Number(row.weight))));
    if (invalid) {
      setSelectedKey(invalid.key);
      setEditingOptions(true);
      setFeedback({ kind: "error", message: `Check the shipping weight for ${invalid.title}.` });
      return;
    }
    const priceError = variantPriceProblem(rows, currency);
    if (priceError) {
      const row = rows.find(r => variantPriceProblem([r], currency));
      if (row) setSelectedKey(row.key);
      setEditingOptions(true);
      setFeedback({ kind: "error", message: priceError });
      return;
    }
    if (removed && !confirmedRemoval) {
      setConfirming("remove");
      return;
    }
    const payload = payloadOf();
    if (mode === "edit") {
      for (const key of Object.keys(payload)) {
        if (key === "seo") {
          const seo = {
            ...(saved.seoTitle !== f.seoTitle ? { title: f.seoTitle.trim() || null } : {}),
            ...(saved.seoDescription !== f.seoDescription ? { description: f.seoDescription.trim() || null } : {}),
          };
          if (Object.keys(seo).length) payload.seo = seo;
          else delete payload.seo;
        } else if (saved[key as keyof Fields] === f[key as keyof Fields]) delete payload[key];
      }
    }
    setBusy("save");
    try {
      if (mode === "create") {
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
          if (mediaItems.length > 0) {
            await callAdminApi(`/products/${res.data.id}/media`, {
              method: "PUT",
              body: mediaPayload(mediaItems, f.title),
            });
          }
          await syncCollectionsForNewProduct(res.data.id);
          router.push(`/products/${res.data.id}`);
          router.refresh();
        }
      } else if (initial?.id) {
        const productId = initial.id;
        const outcome = await persistProductEdit(productWrite, {
          productId,
          readProduct: () => invRead<ProductDetail>(`/products/${encodeURIComponent(productId)}`),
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
        setVersion(outcome.version);
        if (outcome.productSaved) setSaved(f);
        const completed = outcome.completed;
        if (!outcome.ok) {
          finishSave(completed, { part: outcome.part, error: outcome.error, conflict: outcome.conflict, pending: outcome.pendingRequestId });
        } else if (detailsOnly) {
          finishSave(completed, null);
        } else {
          await saveSettings(outcome.version, outcome.rows, completed);
        }
      }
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
      setConfirming(null);
      if (res.pending) setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: "" });
      else if (res.status === 409) setConflict(true);
      else if (!res.ok || !res.data) setFeedback({ kind: "error", message: res.error ?? "Could not archive the product." });
      else {
        setVersion(res.data.version);
        setF((p) => ({ ...p, status: "archived" }));
        setSaved((p) => ({ ...p, status: "archived" }));
        setFeedback({ kind: "ok", message: "Product archived." });
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleDelete() {
    if (!initial?.id) return;
    setFeedback(null);
    setBusy("delete");
    try {
      const res = await callAdminApi(`/products/${initial.id}?expectedVersion=${version}`, { method: "DELETE" });
      setConfirming(null);
      if (res.pending) setFeedback({ kind: "pending", requestId: res.pending.requestId, reason: "" });
      else if (res.status === 409) setConflict(true);
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Could not delete the product." });
      else {
        router.push("/products");
        router.refresh();
      }
    } finally {
      setBusy(null);
    }
  }

  const single = options.length === 0 && rows.length === 1 && /^default/i.test(rows[0]!.title);
  const visibleRows = single ? rows : filterVariantRows(rows, { query: variantQuery, optionValues: variantOptionFilters });
  const activeGroupBy = options.some((o) => o.name.trim().toLowerCase() === variantGroupBy.trim().toLowerCase()) ? variantGroupBy : "";
  const variantGroups = groupVariantRows(visibleRows, activeGroupBy);
  const hasVariantFilters = variantQuery.trim().length > 0 || Object.values(variantOptionFilters).some(Boolean);
  const picked = rows.find((r) => r.key === selectedKey) ?? visibleRows[0] ?? rows[0];
  const expanded = editingOptions || (mode === "edit" && (single || !rows.length));
  const variantChanged = !!variantDraft && JSON.stringify(variantDraft) !== JSON.stringify(picked);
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

  const body = (
    <>
      {mode === "create" && (
        <>
          <LeaveGuard dirty={variantChanged || dirty || mediaDirty || mediaItems.length > 0} />
          <TitleSlot>
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button type="button" variant="secondary">More</Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => setEditingOptions(true)}>Edit variants</DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setOrganizing(true)}>Tax code</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Link href="/products" className={BUTTON_SECONDARY}>Cancel</Link>
            <Button type="button" onClick={() => void handleSave()} disabled={busy !== null} data-archway-action="cm.product.create">
              {busy === "save" ? "Creating…" : f.status === "draft" ? "Create product" : `Create ${f.status} product`}
            </Button>
          </TitleSlot>
        </>
      )}
      {mode === "edit" && (
        <SaveBar
          dirty={dirty}
          guard={variantChanged || digitalDirty || mediaDirty || JSON.stringify(mediaItems) !== JSON.stringify(savedMediaItems)}
          saving={busy === "save"}
          onSave={() => void handleSave()}
          onDiscard={() => discard()}
          saveLabel={f.status === saved.status ? "Save" : `Save as ${f.status}`}
          afterSave={<>
            {prevHref && <Link className={BUTTON_SECONDARY} href={prevHref} aria-label="Previous product"><ChevronLeft aria-hidden className="size-4" /></Link>}
            {nextHref && <Link className={BUTTON_SECONDARY} href={nextHref} aria-label="Next product"><ChevronRight aria-hidden className="size-4" /></Link>}
          </>}
          action="cm.product.update"
          note={conflict ? "" : extra.dirty
            ? "Save includes publishing, tax, shipping, gift card status and metafields. Media saves immediately."
            : "Unsaved changes. Media saves immediately."}
        />
      )}
      <ConfirmDialog
        open={confirming === "variant"}
        onOpenChange={open => { if (!open) setConfirming(null); }}
        title="Discard variant changes?"
        description="Your edits in this panel will be lost."
        confirmLabel="Discard changes"
        danger
        onConfirm={() => { setConfirming(null); setVariantDraft(null); }}
      />
      <ConfirmDialog
        open={confirming === "remove"}
        onOpenChange={open => { if (!open) setConfirming(null); }}
        title="Replace variant options?"
        description="This saves the product. The removed variants lose their prices, SKUs, barcodes and stock permanently. Variants with orders or stock history cannot be removed."
        confirmLabel="Replace options"
        danger
        onConfirm={() => { setConfirming(null); void handleSave(undefined, true); }}
      >
        <div className="my-4 space-y-3 text-sm">
          {options.map(option => <div key={option.id} className="grid gap-2">
            <label>Option<Input readOnly value={option.name} /></label>
            <label>Values<Input readOnly value={option.values.join(", ")} /></label>
          </div>)}
          <p className="text-muted">{removed === 1 ? "Variant being removed" : "Variants being removed"} · {removedRows.map(row => row.title).join(", ")}</p>
        </div>
      </ConfirmDialog>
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

      <div inert={busy === "save"} className={mode === "edit" ? "product-record strong-card-titles" : "product-record"}>
      <DetailLayout
        main={
          <>
            {progress && !conflict && <p role="alert" className="text-sm text-fg">{progress}</p>}
            {conflict && (
              <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-surface p-4 text-sm">
                <TriangleAlert className="size-4 text-warning" aria-hidden />
                <div className="min-w-0 flex-1"><p className="font-medium">This product changed</p>
                <p className="text-muted">Reload the latest values to replace your draft, or keep editing.</p>
                {progress && <p className="text-xs text-muted">{progress}</p>}</div>
                <Button type="button" variant="secondary" size="sm" onClick={() => setConflict(false)} className="mt-2 mr-2">
                  Keep editing
                </Button>
                <Button type="button" variant="secondary" size="sm" onClick={() => window.location.reload()} className="mt-2">
                  Reload
                </Button>
              </div>
            )}
            {pendingNotice(feedback)}

            <form onSubmit={handleSave} className="space-y-5">
              <Card title="Product">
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
                  <div className="[&_.tiptap-editor]:min-h-[72px]! [&:not(:focus-within):not(:has([aria-expanded=true]))_[role=toolbar]]:hidden">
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

            <ProductMedia key={resetKey} onDraft={setMediaDirty}
              items={mediaItems}
              title={f.title}
              uploading={uploading}
              saveMode={mode === "edit" ? "immediate" : "deferred"}
              onFiles={(e) => void handleFileSelect(e)}
              onChange={setMediaItems}
              onCommit={(list) => void commitMedia(list)}
              onError={(message) => setFeedback({ kind: "error", message })}
            />

            {(mode === "create" || initial?.id) && (
              <>
                {(single || (mode === "create" && !expanded)) && picked && (
                  <Card><VariantPrice row={picked} currency={currency} onChange={(patch) => setRowByKey(picked.key, patch)} /></Card>
                )}
                <Card
                  title={mode === "create" ? "Variants" : expanded ? "Options" : undefined}
                  actions={
                    (expanded || mode === "create") && options.length < 3 ? (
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
                      <div hidden={!expanded && mode === "edit"} className="space-y-3">
                        {options.map((opt, oi) => (
                          <div key={opt.id} className="grid gap-3 sm:grid-cols-[1fr_2fr]">
                            <div className="flex items-end gap-2">
                              <div className="flex-1">
                                <Label className="text-[13px]" htmlFor={`opt-name-${opt.id}`}>{mode === "create" ? "Option name" : `Option ${oi + 1} name`}</Label>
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
                              <Label className="text-[13px]" htmlFor={`opt-val-${opt.id}`}>Option values</Label>
                              {mode === "create" ? (
                                <Input id={`opt-val-${opt.id}`} key={JSON.stringify(opt.values)}
                                  defaultValue={opt.values.join(", ")}
                                  onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); } }}
                                  onBlur={e => {
                                    const values = e.target.value.split(",").map(v => v.trim()).filter(Boolean);
                                    const unique = values.filter((v, i) => values.findIndex(x => x.toLowerCase() === v.toLowerCase()) === i);
                                    if (unique.length && JSON.stringify(unique) !== JSON.stringify(opt.values)) rebuildFromOptions(options.map(o => o.id === opt.id ? { ...o, values: unique } : o));
                                    else e.target.value = opt.values.join(", ");
                                  }} />
                              ) : <>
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
                              </>}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Generated Variant Grid with filter/group controls + bulk edit toolbar */}
                    {rows.length > 0 && !single && (
                      <div className="space-y-2">
                        <div className={expanded ? "flex flex-wrap items-center gap-2 [&_[data-slot=select-field]]:w-auto" : "hidden"} data-testid="variant-controls">
                          <Input
                            aria-label="Filter variants"
                            value={variantQuery}
                            onChange={(e) => setVariantQuery(e.target.value)}
                            placeholder="Search variants or SKU"
                            className="h-8 min-w-32 flex-1 text-xs"
                          />
                          {options
                            .filter((opt) => opt.name.trim() && opt.values.length > 0)
                            .map((opt) => (
                              <SelectField key={opt.id} aria-label={`Filter by ${opt.name}`}
                                value={`v:${variantOptionFilters[opt.name] ?? ""}`}
                                onValueChange={value => setVariantOptionFilters(prev => ({ ...prev, [opt.name]: value.slice(2) }))}
                                options={[{ value: "v:", label: `All ${opt.name}` }, ...opt.values.map(value => ({ value: `v:${value}`, label: value }))]} />
                            ))}
                          {options.some((opt) => opt.name.trim() && opt.values.length > 0) && (
                            <SelectField aria-label="Group variants by" value={`g:${activeGroupBy}`} onValueChange={value => setVariantGroupBy(value.slice(2))}
                              options={[{ value: "g:", label: "Group by: None" }, ...options
                                .filter(opt => opt.name.trim() && opt.values.length > 0)
                                .map(opt => ({ value: `g:${opt.name}`, label: `Group by: ${opt.name}` }))]} />
                          )}
                          {mode === "edit" && gridLocationChoices.length > 1 && (
                            <SelectField aria-label="Inventory location" value={activeLocationId || gridLocationChoices[0]?.id || ""}
                              onValueChange={setActiveLocationId}
                              options={gridLocationChoices.map(loc => ({ value: loc.id, label: `Stock at: ${loc.name}` }))} />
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
                          <table className={mode === "edit" ? "w-full text-left text-sm [&_thead_th]:font-medium!" : "w-full text-left text-sm"} data-testid="variant-grid">
                            <thead className="text-xs text-muted">
                              <tr>
                                <th hidden={!expanded} className="w-8 px-2.5 py-1.5">
                                  <SharedCheckbox
                                    aria-label="Select all variants"
                                    checked={allVisibleChecked}
                                    onCheckedChange={() => {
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
                                <th className="px-2.5 py-1.5 font-medium">{mode === "edit" ? "Option" : "Variant"}</th>
                                <th className="px-2.5 py-1.5 font-medium">Price</th>
                                {mode === "edit" || expanded ? <th className="px-2.5 py-1.5 font-medium">Ready to sell</th> : null}
                                {mode === "create" && <th className="px-2.5 py-1.5 font-medium">SKU</th>}
                                {mode === "create" ? locations.map(loc => (
                                  <th key={loc.id} className="px-2.5 py-1.5 font-medium">{loc.name}</th>
                                )) : <th className="px-2.5 py-1.5 font-medium">In stock</th>}
                                {mode === "edit" && <th className="px-2.5 py-1.5 font-medium">SKU</th>}
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-line">
                              {visibleRows.length === 0 ? (
                                <tr>
                                  <td colSpan={mode === "create" ? 5 + locations.length : 6} className="px-3 py-6 text-center text-xs text-muted">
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
                                            <SharedCheckbox
                                              aria-label={`Select group ${group.groupValue}`}
                                              checked={groupAllChecked}
                                              onCheckedChange={() => {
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
                                          <td colSpan={mode === "create" ? 4 + locations.length : 5} className="px-2.5 py-1.5 text-xs font-semibold text-fg">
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
                                        const location = expanded ? r.locationLevels?.find(l => l.locationId === activeLocationId) : undefined;
                                        const stockKnown = r.tracked !== false && !r.unknown?.includes("onHand");
                                        return (
                                          <tr key={r.key} className={expanded && isPicked ? "bg-hover/60" : ""}>
                                            <td hidden={!expanded} className="px-2.5 py-1.5">
                                              <SharedCheckbox
                                                aria-label={`Select variant ${r.title}`}
                                                checked={checkedKeys.has(r.key)}
                                                onCheckedChange={() => {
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
                                                  onClick={() => { setSelectedKey(r.key); if (!expanded) setVariantDraft(r); }}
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
                                                  onClick={() => { setSelectedKey(r.key); if (!expanded) setVariantDraft(r); }}
                                                  aria-pressed={isPicked}
                                                  className="font-medium text-fg hover:underline cursor-pointer text-left"
                                                >
                                                  {r.title}
                                                </button>
                                              </div>
                                            </td>
                                            <td aria-label={`Grid price for ${r.title}`} className="px-2.5 py-2 tabular-nums">{r.price && !moneyProblem(r.price, currency) ? new Intl.NumberFormat("en-US", { style: "currency", currency }).format(Number(r.price)) : r.price || "—"}</td>
                                            {mode === "create" && <td className="px-2.5 py-2">{r.sku || "—"}</td>}
                                            {(mode === "edit" || expanded) && <td aria-label={`Ready to sell in grid for ${r.title}`} className="px-2.5 py-2 tabular-nums">
                                              {mode === "create" ? (r.tracked && locations.length > 0 ? locations.reduce((n, loc) => n + (Number(r.qty[loc.id]) || 0), 0) : "—")
                                                : stockKnown ? (location ? location.available : availableOf(r)) ?? "—" : "—"}
                                            </td>}
                                            {mode === "create" ? locations.map(loc => (
                                              <td key={loc.id} className="px-2.5 py-2">
                                                {r.tracked ? (
                                                  <Input aria-label={`Grid quantity at ${loc.name} for ${r.title}`} inputMode="numeric"
                                                    value={r.qty[loc.id] ?? ""}
                                                    onChange={event => setRowByKey(r.key, setQty(r, loc.id, event.target.value))}
                                                    className="h-7 w-20 text-right tabular-nums" />
                                                ) : "—"}
                                              </td>
                                            )) : <td className="px-2.5 py-2 tabular-nums">{stockKnown ? location?.onHand ?? r.onHand : "—"}</td>}
                                            {mode === "edit" && <td className="px-2.5 py-2">{r.sku || "—"}</td>}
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

                    {!single && picked && (mode === "edit" || expanded) && (
                      <div hidden={!expanded} className="border-t border-line pt-4">
                        <p className="mb-3 text-sm font-medium text-fg">Selected variant: {picked.title}</p>
                        <VariantBlocks
                          priceLayout="inline"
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

                {(single || (mode === "create" && !expanded)) && picked && (
                  <VariantBlocks mode={mode} locations={mode === "create" && single ? locations : undefined} row={picked} currency={currency} mediaItems={mode === "edit" ? mediaItems : undefined} onChange={(patch) => setRowByKey(picked.key, patch)} />
                )}
              </>
            )}

            {variantDraft && (
              <SidePanel title={`${f.title}, ${variantDraft.title}`} onClose={() => { if (variantChanged) setConfirming("variant"); else setVariantDraft(null); }}
                footer={<div className="flex justify-end gap-2">
                  <Button variant="secondary" onClick={() => setVariantDraft(null)}>Cancel</Button>
                  <Button disabled={!!variantPriceProblem([variantDraft], currency) || (!!variantDraft.weight && !/^\d+$/.test(variantDraft.weight))}
                    onClick={() => { setRowByKey(variantDraft.key, variantDraft); setVariantDraft(null); }}>Done</Button>
                </div>}>
                <p className="mb-4 text-sm text-muted">Save the product to apply these changes.</p>
                <VariantBlocks priceLayout="panel" mode={mode} row={variantDraft} currency={currency} mediaItems={mediaItems}
                  onChange={patch => setVariantDraft({ ...variantDraft, ...patch })} />
              </SidePanel>
            )}
            {extra.pendingHidden && <p role="status" className="text-sm text-muted">Save applies to visible fields. Switch back to edit other categories. Discard clears all edits.</p>}
            {extra.cards}
            {settings && <DigitalAssetsCard open={digitalOpen} onClose={() => setDigitalOpen(false)} key={`digital-${resetKey}`} onDraft={setDigitalDirty} variants={settings.product.variants} assets={settings.assets} />}
          </>
        }
        aside={
          <>
            <Card title="Status">
              {mode === "edit" && <p className="mb-1.5 text-[13px] font-medium text-fg">
                {saved.status === "archived" || saved.status === "draft" || extra.inStore === false
                  ? "Hidden from the store" : extra.inStore === undefined ? "Store visibility · Not known"
                  : saved.status === "unlisted" ? "Available by direct link" : "Shown in the store"}
              </p>}
              {mode === "create" && <p className="mb-1.5 text-[13px] font-medium">{f.status === "unlisted" ? "Available by direct link" : f.status === "active" ? "Create as active" : "Hidden from the store"}</p>}
              <SimpleSelect
                id="product-status"
                className="h-9 text-sm font-normal"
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
            {organizing && extra.publishing}
            <Card title={mode === "create" ? "Organization" : "Where it belongs"}>
              <div className="space-y-3">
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
                {mode === "edit" && (
                <div>
                  <Label htmlFor="product-collections" className="text-[13px]">Collection</Label>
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
                )}
                <div>
                  <Label htmlFor="product-vendor" className="text-[13px]">Made by</Label>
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
                {(mode === "create" || organizing) && <>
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
                    <p className="mt-1 text-xs text-muted">Save to apply this category and its fields. Saved values from other categories stay on this product.</p>
                  )}
                </div>
                {mode === "create" && (
                <div>
                  <Label htmlFor="product-collections" className="text-[13px]">Collection</Label>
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
                )}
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
                </>}
                {mode === "create" && (organizing || !!f.taxCode) && (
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
              </div>
            </Card>
            <Card
              title="Search results"
              actions={mode === "edit" &&
                <Button type="button" variant="ghost" className="text-fg!" size="sm" onClick={() => setSeoOpen((o) => !o)} aria-expanded={seoOpen}>
                  {seoOpen ? "Hide" : "Edit"}
                </Button>
              }
            >
              {!seoOpen && <div className="space-y-2" data-testid="seo-preview">
                <p className="truncate text-sm font-medium [color:LinkText]">{f.seoTitle || f.title || "Page title"}</p>

                <p className="line-clamp-2 text-xs text-muted">
                  {f.seoDescription || stripHtml(f.descriptionHtml) || "Add a description to see how this page appears in search results."}
                </p>
              </div>}
              {seoOpen && (
                <div className="space-y-3">
                  <div>
                    <Label htmlFor="seo-title" className="text-[13px]">Page title</Label>
                    <Input id="seo-title" value={f.seoTitle} onChange={(e) => set("seoTitle", e.target.value)} />
                  </div>
                  <div>
                    <Label htmlFor="seo-description" className="text-[13px]">Meta description</Label>
                    <Textarea id="seo-description" rows={2} value={f.seoDescription} onChange={(e) => set("seoDescription", e.target.value)} />
                  </div>
                  <div>
                    <Label htmlFor="product-handle" className="text-[13px]">Web address</Label>
                    <Input id="product-handle" name="handle" required value={f.handle} onChange={(e) => set("handle", e.target.value)} className="font-mono" />
                  </div>
                </div>
              )}
            </Card>
          </>
        }
      />
      </div>
    </>
  );

  if (mode === "create") return body;
  const storeHref = extra.inStore && (saved.status === "active" || saved.status === "unlisted")
    ? catalogLink(storeHost, "products", saved.handle) : null;
  return (
    <Page
      title={saved.title || "Product"}
      breadcrumb={[{ label: "Products", href: "/products" }]}

      secondary={[
        storeHref && <a key="store" className={BUTTON_SECONDARY} href={storeHref} target="_blank" rel="noopener noreferrer">See in store</a>,
        <MoreActions
          key="more"
          onOptions={() => setEditingOptions(true)}
          settings={<>
            {independentDrafts && <>
              <DropdownMenuItem onSelect={() => void handleSave(undefined, false, true)}>Save product details only</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => void saveSettingsOnly()}>Save product settings only</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => discard(true)}>Discard product details only</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => extra.reset()}>Discard product settings only</DropdownMenuItem>
            </>}
            <DropdownMenuItem onSelect={() => setOrganizing(true)}>Category and tags</DropdownMenuItem>
            {extra.publishing && <DropdownMenuItem onSelect={() => setOrganizing(true)}>Publishing</DropdownMenuItem>}
            {settings && <>
              <DropdownMenuItem onSelect={() => extra.openPanel("delivery")}>Delivery and taxes</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => extra.openPanel("fields")}>Custom fields</DropdownMenuItem>
              {settings.product.variants.length > 0 && <DropdownMenuItem onSelect={() => setDigitalOpen(true)}>Digital downloads</DropdownMenuItem>}
            </>}
          </>}
          onDuplicate={() => setDuplicating(true)}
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

    >
      {body}
      {initial?.id && duplicating && <DuplicateAction productId={initial.id} title={saved.title} onClose={() => setDuplicating(false)} />}
      {initial?.id && (
        <ProductActivityDialog key={activityKey} productId={initial.id} currency={currency} open={activityOpen} onClose={() => setActivityOpen(false)} />
      )}
    </Page>
  );
}

function MoreActions({
  onOptions, settings,
  disabled,
  archived,
  onArchive,
  onDelete,
  onDuplicate,
  onViewActivity,
}: {
  disabled: boolean;
  archived: boolean;
  onArchive: () => void;
  onDelete: () => void;
  onDuplicate: () => void;
  settings: ReactNode;
  onOptions: () => void;
  onViewActivity: () => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" disabled={disabled} className={BUTTON_SECONDARY}>
          More <MoreHorizontal className="size-3.5" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {settings}
        <DropdownMenuItem onSelect={onOptions}>Edit options</DropdownMenuItem>
        <DropdownMenuItem onSelect={onDuplicate}>Duplicate</DropdownMenuItem>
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
