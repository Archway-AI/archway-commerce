"use client";

import { memo, useCallback, useEffect, useMemo, useState, type ClipboardEvent, type KeyboardEvent, type MouseEvent } from "react";
import { ChevronDown, ChevronRight, Columns3, Redo2, Search, Undo2, X } from "lucide-react";
import { callAdminApi, GovernedFeedback } from "../../../../components/governed-notice.tsx";
import { ProductThumb } from "../../../../components/inv-ui/product-thumb.tsx";
import { SaveBar } from "../../../../components/save-bar.tsx";
import { Button } from "../../../../components/ui/button.tsx";
import { Input } from "../../../../components/ui/input.tsx";
import { NativeSelect } from "../../../../components/ui/native-select.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../../../components/ui/popover.tsx";
import { useGovernedAction } from "../../../../components/use-governed-action.ts";
import {
  applyFillRange,
  applyPasteGrid,
  categoryOptionsForBulk,
  cellError,
  COLUMN_GROUPS,
  columns,
  DEFAULT_HIDDEN_COLUMNS,
  fields,
  gridRows,
  prepareBatch,
  selectionBounds,
  toggleCollapsedProduct,
  visibleGridRows,
  type BulkCategoryOption,
  type BulkProduct,
  type CellSelection,
  type Edits,
  type Field,
  type GridRow,
} from "./bulk-edit.ts";

const choices: Partial<Record<Field, string[]>> = {
  status: ["active", "draft", "unlisted", "archived"],
  taxable: ["Yes", "No"],
  inventoryTracked: ["Yes", "No"],
  inventoryPolicy: ["deny", "continue"],
  requiresShipping: ["Yes", "No"],
};

const STATUS_LABELS: Record<string, string> = {
  active: "Active",
  draft: "Draft",
  unlisted: "Unlisted",
  archived: "Archived",
};

const POLICY_LABELS: Record<string, string> = {
  deny: "Stop selling",
  continue: "Continue selling",
};

function statusPillClass(value: string): string {
  switch (value.toLowerCase()) {
    case "active":
      return "bg-[var(--ds-success-soft)] text-success border-success/25";
    case "draft":
      return "bg-[var(--ds-info-soft)] text-info border-info/25";
    case "unlisted":
      return "bg-[var(--ds-warning-soft)] text-warning border-warning/25";
    default:
      return "bg-surface-strong text-muted border-line-strong";
  }
}

const NUMERIC_FIELDS = new Set<Field>(["priceMinor", "compareAtPriceMinor", "costMinor", "weight"]);
const CURRENCY_FIELDS = new Set<Field>(["priceMinor", "compareAtPriceMinor", "costMinor"]);
const VENDOR_DATALIST_ID = "bulk-product-vendors";

type HistoryState = { past: Edits[]; present: Edits; future: Edits[] };
const EMPTY_HISTORY: HistoryState = { past: [], present: {}, future: [] };

// Tab follows the native input order. Enter moves vertically, skipping product cells shared by sibling variants.
function navigate(event: KeyboardEvent<HTMLTableElement>) {
  if (event.key !== "Enter" || event.nativeEvent.isComposing || !(event.target instanceof HTMLElement)) return;
  const field = event.target.dataset.field;
  if (!field) return;
  event.preventDefault();
  const cells = [...event.currentTarget.querySelectorAll<HTMLElement>(`[data-field="${field}"]`)];
  cells[cells.indexOf(event.target) + (event.shiftKey ? -1 : 1)]?.focus();
}

function columnWidthClass(field: Field): string {
  switch (field) {
    case "title":
      return "min-w-[260px] max-w-[340px]";
    case "tags":
    case "seoTitle":
    case "seoDescription":
      return "min-w-52";
    case "categoryId":
      return "min-w-48";
    case "vendor":
    case "productType":
      return "min-w-40";
    case "status":
      return "min-w-32";
    case "taxable":
    case "inventoryTracked":
    case "inventoryPolicy":
    case "requiresShipping":
      return "min-w-32";
    case "priceMinor":
    case "compareAtPriceMinor":
    case "costMinor":
    case "sku":
    case "barcode":
    case "weight":
    case "hsCode":
      return "min-w-32";
    default:
      return "min-w-36";
  }
}

const EditorRow = memo(function EditorRow({
  row,
  index,
  isFirstVariant,
  variantCount,
  collapsed,
  extraColumns,
  categoryOptions,
  disabled,
  edits,
  selection,
  draggingField,
  onToggleCollapse,
  change,
  onSelectCell,
  onStartFillDrag,
  onHoverFillRow,
  onPasteCell,
}: {
  row: GridRow;
  index: number;
  isFirstVariant: boolean;
  variantCount: number;
  collapsed: boolean;
  extraColumns: Field[];
  categoryOptions: readonly BulkCategoryOption[];
  disabled: boolean;
  edits: Edits[number] | undefined;
  selection: { field: Field; start: number; end: number } | null;
  draggingField: Field | null;
  onToggleCollapse: (productId: string) => void;
  change: (index: number, field: Field, value: string) => void;
  onSelectCell: (index: number, field: Field, shiftKey: boolean) => void;
  onStartFillDrag: (index: number, field: Field) => void;
  onHoverFillRow: (index: number, field: Field) => void;
  onPasteCell: (index: number, field: Field, event: ClipboardEvent<HTMLInputElement>) => void;
}) {
  const { product, variant, values } = row;
  const variantSubtitle = [variant?.title, variant?.currency].filter(Boolean).join(" · ");
  const showVariantSub = Boolean(variant && (variantCount > 1 || (variant.title && variant.title !== "Default Title")));
  const label = [product.title, variant?.title, variant?.currency].filter(Boolean).join(" · ");

  const titleInitial = values.title;
  const titleValue = titleInitial !== undefined ? (edits?.title ?? titleInitial) : undefined;
  const titleDirty = titleInitial !== undefined && titleValue !== titleInitial;
  const titleError = titleDirty && titleValue !== undefined ? cellError("title", titleValue, variant?.currency ?? "") : undefined;
  const titleInRange = selection !== null && selection.field === "title" && index >= selection.start && index <= selection.end;
  const titleIsFillCorner = selection !== null && selection.field === "title" && index === selection.end && titleInitial !== undefined;

  return (
    <tr className={`group ${isFirstVariant ? (index > 0 ? "border-t border-line" : "") : "border-t border-line/50"}`}>
      {isFirstVariant ? (
        <th
          scope="row"
          data-in-range={titleInRange ? "true" : undefined}
          onMouseEnter={() => { if (draggingField === "title") onHoverFillRow(index, "title"); }}
          className={`relative min-w-[260px] max-w-[340px] border-r border-line px-2.5 py-1 text-left text-[13px] font-normal align-middle sm:sticky sm:left-0 sm:z-10 ${
            titleError
              ? "bg-danger/10"
              : titleInRange
                ? "bg-surface ring-2 ring-inset ring-primary"
                : titleDirty
                  ? "bg-primary/8"
                  : "bg-surface group-hover:bg-hover/40"
          }`}
        >
          <div className="flex items-center gap-2">
            {variantCount > 1 ? (
              <button
                type="button"
                disabled={disabled}
                aria-expanded={!collapsed}
                aria-label={collapsed ? `Expand ${variantCount} variants for ${product.title}` : `Collapse ${variantCount} variants for ${product.title}`}
                onClick={() => onToggleCollapse(product.id)}
                className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-muted hover:bg-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-40"
              >
                {collapsed ? <ChevronRight className="size-3.5" aria-hidden /> : <ChevronDown className="size-3.5" aria-hidden />}
              </button>
            ) : null}
            <ProductThumb url={product.imageUrl ?? null} size={24} alt="" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                {titleValue !== undefined ? (
                  <Input
                    aria-label={`${fields.title} · ${label}`}
                    aria-invalid={Boolean(titleError)}
                    aria-describedby={titleError ? `error-${index}-title` : undefined}
                    data-field="title"
                    disabled={disabled}
                    value={titleValue}
                    onClick={(event) => onSelectCell(index, "title", event.shiftKey)}
                    onFocus={() => { if (!draggingField) onSelectCell(index, "title", false); }}
                    onChange={(event) => change(index, "title", event.target.value)}
                    onPaste={(event) => onPasteCell(index, "title", event)}
                    className={`h-7 w-full border bg-transparent px-1.5 text-[13px] font-medium text-fg shadow-none focus-visible:ring-0 ${
                      titleError ? "border-danger" : titleDirty ? "border-primary/60" : "border-transparent hover:border-line-strong focus:border-transparent"
                    }`}
                  />
                ) : (
                  <span className="truncate font-medium text-fg" title={product.title}>{product.title}</span>
                )}
                {collapsed && variantCount > 1 && (
                  <span
                    data-testid={`variant-count-${product.id}`}
                    className="shrink-0 rounded-full border border-line bg-surface-subtle px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-muted"
                  >
                    {variantCount} variants
                  </span>
                )}
              </div>
              {showVariantSub && variantSubtitle && (
                <div className="truncate px-1.5 text-[11px] font-normal text-muted" title={label}>{variantSubtitle}</div>
              )}
              {titleError && <p id={`error-${index}-title`} className="px-1.5 py-0.5 text-xs text-danger">{titleError}</p>}
            </div>
          </div>
          {titleIsFillCorner && !disabled && (
            <button
              type="button"
              aria-label={`Fill handle for ${fields.title}`}
              title="Drag to fill rows"
              onMouseDown={(event) => {
                event.preventDefault();
                onStartFillDrag(index, "title");
              }}
              className="absolute -bottom-1 -right-1 z-20 size-2.5 cursor-crosshair rounded-[2px] border border-bg bg-primary"
            />
          )}
        </th>
      ) : (
        <th
          scope="row"
          className="min-w-[260px] max-w-[340px] border-r border-line bg-surface py-1.5 pl-12 pr-3 text-left text-xs font-normal text-muted align-middle group-hover:bg-hover/40 sm:sticky sm:left-0 sm:z-10"
        >
          <div className="flex items-center gap-1.5">
            <span aria-hidden className="inline-block h-2.5 w-2 shrink-0 rounded-bl-[2px] border-b border-l border-line-strong" />
            <span className="truncate" title={label}>{variantSubtitle || "Variant"}</span>
          </div>
        </th>
      )}
      {extraColumns.map((field) => {
        const initial = values[field];
        if (initial === undefined) {
          return <td key={field} className="border-l border-line bg-surface-subtle/60" />;
        }
        const value = edits?.[field] ?? initial;
        const dirty = initial !== value;
        const error = dirty && cellError(field, value, variant?.currency ?? "");
        const options = choices[field];
        const isNumeric = NUMERIC_FIELDS.has(field);
        const inRange = selection !== null && selection.field === field && index >= selection.start && index <= selection.end;
        const isFillCorner = selection !== null && selection.field === field && index === selection.end;
        const baseControl = {
          "aria-label": `${fields[field]} · ${label}`,
          "aria-invalid": Boolean(error),
          "aria-describedby": error ? `error-${index}-${field}` : undefined,
          "data-field": field,
          disabled,
          value,
          onClick: (event: MouseEvent<HTMLInputElement | HTMLSelectElement>) => onSelectCell(index, field, event.shiftKey),
          onFocus: () => {
            if (!draggingField) onSelectCell(index, field, false);
          },
          onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => change(index, field, event.target.value),
        };
        const categoryTitle =
          field === "categoryId"
            ? value === (product.categoryId ?? "")
              ? (product.categoryFullName ?? product.categoryName ?? undefined)
              : (categoryOptions.find((c) => c.id === value)?.name ?? (value || undefined))
            : undefined;
        return (
          <td
            key={field}
            data-in-range={inRange ? "true" : undefined}
            onMouseEnter={() => { if (draggingField === field) onHoverFillRow(index, field); }}
            className={`relative border-l border-line px-1.5 py-1 align-middle ${
              error
                ? "bg-danger/10"
                : inRange
                  ? "bg-primary/[0.06] ring-2 ring-inset ring-primary"
                  : dirty
                    ? "bg-primary/8"
                    : "group-hover:bg-hover/30"
            }`}
          >
            {field === "status" && options ? (
              <NativeSelect
                {...baseControl}
                className={`h-7 w-full rounded-full border pl-2.5 pr-7 text-xs font-medium shadow-none focus-visible:ring-0 ${statusPillClass(value)}`}
              >
                {!options.includes(initial) && <option value={initial}>{STATUS_LABELS[initial] ?? initial}</option>}
                {options.map((option) => (
                  <option key={option} value={option}>
                    {STATUS_LABELS[option] ?? option}
                  </option>
                ))}
              </NativeSelect>
            ) : field === "categoryId" && categoryOptions.length > 0 ? (
              <div className="flex items-center gap-1">
                <NativeSelect
                  {...baseControl}
                  title={categoryTitle}
                  className={`h-7 min-w-0 flex-1 border px-2 text-xs shadow-none focus-visible:ring-0 ${
                    value
                      ? "rounded-full border-violet-500/25 bg-violet-500/10 font-medium text-violet-700 dark:text-violet-300"
                      : "rounded-[var(--radius-sm)] border-transparent bg-transparent text-muted hover:border-line-strong"
                  }`}
                >
                  <option value="">None</option>
                  {value && !categoryOptions.some((c) => c.id === value) && <option value={value}>{value}</option>}
                  {categoryOptions.map((cat) => (
                    <option key={cat.id} value={cat.id}>{cat.name}</option>
                  ))}
                </NativeSelect>
                {value && !disabled && (
                  <button
                    type="button"
                    aria-label={`Clear category for ${product.title}`}
                    title="Clear category"
                    onClick={() => change(index, "categoryId", "")}
                    className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-muted hover:bg-hover hover:text-fg"
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                )}
              </div>
            ) : options ? (
              <NativeSelect
                {...baseControl}
                className={`h-7 w-full border bg-transparent px-2 text-[13px] shadow-none focus-visible:ring-0 ${
                  error ? "border-danger" : dirty ? "border-primary/60" : "border-transparent hover:border-line-strong"
                }`}
              >
                {!options.includes(initial) && <option value={initial}>{initial}</option>}
                {options.map((option) => (
                  <option key={option} value={option}>
                    {field === "inventoryPolicy" ? (POLICY_LABELS[option] ?? option) : option}
                  </option>
                ))}
              </NativeSelect>
            ) : (
              <Input
                {...baseControl}
                list={field === "vendor" ? VENDOR_DATALIST_ID : undefined}
                onPaste={(event) => onPasteCell(index, field, event)}
                inputMode={field === "weight" ? "numeric" : CURRENCY_FIELDS.has(field) ? "decimal" : "text"}
                placeholder={field === "tags" ? "Comma-separated" : ""}
                className={`h-7 w-full border bg-transparent px-2 text-[13px] shadow-none focus-visible:ring-0 ${
                  isNumeric ? "text-right tabular-nums" : ""
                } ${error ? "border-danger" : dirty ? "border-primary/60" : "border-transparent hover:border-line-strong focus:border-transparent"}`}
              />
            )}
            {isFillCorner && !disabled && (
              <button
                type="button"
                aria-label={`Fill handle for ${fields[field]}`}
                title="Drag to fill rows"
                onMouseDown={(event) => {
                  event.preventDefault();
                  onStartFillDrag(index, field);
                }}
                className="absolute -bottom-1 -right-1 z-20 size-2.5 cursor-crosshair rounded-[2px] border border-bg bg-primary"
              />
            )}
            {error && <p id={baseControl["aria-describedby"]} className="max-w-48 px-2 py-0.5 text-xs text-danger">{error}</p>}
          </td>
        );
      })}
    </tr>
  );
});

export function BulkEditor({
  products,
  categories = [],
  initialCollapsed = [],
}: {
  products: BulkProduct[];
  categories?: readonly BulkCategoryOption[];
  initialCollapsed?: readonly string[];
}) {
  const action = useGovernedAction();
  const rows = useMemo(() => gridRows(products), [products]);
  const categoryOptions = useMemo(() => categoryOptionsForBulk(products, categories), [products, categories]);
  // Reload after a version conflict must also reset the draft. Keep feedback outside that reset.
  const revision = rows.map(({ product, variant }) => `${product.id}.${product.version}.${variant?.id}.${variant?.version}`).join("/");
  return (
    <div className="min-w-0 max-w-full space-y-2.5">
      <GovernedFeedback feedback={action.feedback} onStartOver={action.startOver} />
      <Sheet
        key={revision}
        productCount={products.length}
        rows={rows}
        categoryOptions={categoryOptions}
        initialCollapsed={initialCollapsed}
        action={action}
      />
    </div>
  );
}

function Sheet({
  productCount,
  rows,
  categoryOptions,
  initialCollapsed,
  action,
}: {
  productCount: number;
  rows: GridRow[];
  categoryOptions: readonly BulkCategoryOption[];
  initialCollapsed: readonly string[];
  action: ReturnType<typeof useGovernedAction>;
}) {
  const [hidden, setHidden] = useState<Field[]>(() => [...DEFAULT_HIDDEN_COLUMNS]);
  const [collapsedProducts, setCollapsedProducts] = useState<Set<string>>(() => new Set(initialCollapsed));
  const [colQuery, setColQuery] = useState("");
  // Product title is always pinned in the sticky first column (matching Shopify Admin Bulk Editor).
  const visible = useMemo(() => columns.filter((field) => field === "title" || !hidden.includes(field)), [hidden]);
  const extraColumns = useMemo(() => visible.filter((field) => field !== "title"), [visible]);
  const renderedRows = useMemo(() => visibleGridRows(rows, collapsedProducts), [rows, collapsedProducts]);
  const [history, setHistory] = useState<HistoryState>(EMPTY_HISTORY);
  const [selection, setSelection] = useState<CellSelection | null>(null);
  const [fillDrag, setFillDrag] = useState<{ field: Field; anchorRow: number; value: string } | null>(null);

  const sharedCurrency = useMemo(() => {
    const currencies = new Set(rows.map((r) => r.variant?.currency).filter((c): c is string => Boolean(c)));
    return currencies.size === 1 ? [...currencies][0]! : null;
  }, [rows]);

  const vendorSuggestions = useMemo(() => {
    const seen = new Set<string>();
    for (const r of rows) {
      const v = r.product.vendor?.trim();
      if (v) seen.add(v);
    }
    return [...seen].sort((a, b) => a.localeCompare(b));
  }, [rows]);

  const toggleProductCollapsed = useCallback((productId: string) => {
    setCollapsedProducts((prev) => toggleCollapsedProduct(prev, productId));
  }, []);

  const edits = history.present;
  const bounds = useMemo(() => selectionBounds(selection), [selection]);
  const { cells, changedRows, error, body } = prepareBatch(rows, edits);

  const pushEdits = useCallback((compute: (current: Edits) => Edits) => {
    setHistory((prev) => {
      const next = compute(prev.present);
      if (next === prev.present) return prev;
      return { past: [...prev.past.slice(-99), prev.present], present: next, future: [] };
    });
  }, []);

  const change = useCallback((index: number, field: Field, value: string) => {
    pushEdits((current) => ({ ...current, [index]: { ...current[index], [field]: value } }));
  }, [pushEdits]);

  const undo = useCallback(() => {
    setHistory((prev) => {
      if (prev.past.length === 0) return prev;
      const previous = prev.past[prev.past.length - 1]!;
      return { past: prev.past.slice(0, -1), present: previous, future: [prev.present, ...prev.future.slice(0, 99)] };
    });
  }, []);

  const redo = useCallback(() => {
    setHistory((prev) => {
      if (prev.future.length === 0) return prev;
      const next = prev.future[0]!;
      return { past: [...prev.past.slice(-99), prev.present], present: next, future: prev.future.slice(1) };
    });
  }, []);

  const onSelectCell = useCallback((index: number, field: Field, shiftKey: boolean) => {
    setSelection((prev) => {
      if (shiftKey && prev && prev.field === field) {
        return { field, anchorRow: prev.anchorRow, focusRow: index };
      }
      if (!shiftKey && prev && prev.field === field && prev.anchorRow === index && prev.focusRow === index) {
        return prev;
      }
      return { field, anchorRow: index, focusRow: index };
    });
  }, []);

  const onStartFillDrag = useCallback((index: number, field: Field) => {
    const val = edits[index]?.[field] ?? rows[index]?.values[field];
    if (val === undefined) return;
    setSelection({ field, anchorRow: index, focusRow: index });
    setFillDrag({ field, anchorRow: index, value: val });
  }, [edits, rows]);

  const onHoverFillRow = useCallback((index: number, field: Field) => {
    setSelection((prev) => (prev && prev.field === field ? { ...prev, focusRow: index } : prev));
  }, []);

  useEffect(() => {
    if (!fillDrag) return;
    const onUp = () => {
      const targetRow = selection?.field === fillDrag.field ? selection.focusRow : fillDrag.anchorRow;
      if (targetRow !== fillDrag.anchorRow) {
        pushEdits((current) => applyFillRange(rows, current, fillDrag.field, fillDrag.anchorRow, targetRow, fillDrag.value));
      }
      setFillDrag(null);
    };
    window.addEventListener("mouseup", onUp);
    return () => window.removeEventListener("mouseup", onUp);
  }, [fillDrag, selection, rows, pushEdits]);

  const fillSelection = useCallback(() => {
    if (!selection) return;
    const val = edits[selection.anchorRow]?.[selection.field] ?? rows[selection.anchorRow]?.values[selection.field];
    if (val === undefined) return;
    pushEdits((current) => applyFillRange(rows, current, selection.field, selection.anchorRow, selection.focusRow, val));
  }, [selection, edits, rows, pushEdits]);

  const onPasteCell = useCallback((index: number, field: Field, event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (!/[\t\r\n]/.test(text)) return;
    event.preventDefault();
    pushEdits((current) => applyPasteGrid(rows, current, visible, index, field, text).edits);
  }, [rows, visible, pushEdits]);

  const onTableKeyDown = useCallback((event: KeyboardEvent<HTMLTableElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
      return;
    }
    if (event.ctrlKey && event.key.toLowerCase() === "y") {
      event.preventDefault();
      redo();
      return;
    }
    navigate(event);
  }, [undo, redo]);

  const rangeCount = useMemo(() => {
    if (!bounds || bounds.start === bounds.end) return 0;
    let count = 0;
    for (let i = bounds.start; i <= bounds.end; i += 1) {
      if (rows[i]?.values[bounds.field] !== undefined) count += 1;
    }
    return count;
  }, [bounds, rows]);

  const filteredGroups = useMemo(() => {
    const q = colQuery.trim().toLowerCase();
    return COLUMN_GROUPS.map((g) => ({
      group: g.group,
      fields: g.fields.filter((f) => !q || fields[f].toLowerCase().includes(q) || g.group.toLowerCase().includes(q)),
    })).filter((g) => g.fields.length > 0);
  }, [colQuery]);

  const isDefaultColumns =
    hidden.length === DEFAULT_HIDDEN_COLUMNS.length &&
    DEFAULT_HIDDEN_COLUMNS.every((col) => hidden.includes(col));

  async function save() {
    if (!body || !cells) return;
    const result = await action.run({
      keyPrefix: `ui-bulk-products-${rows[0]!.product.id}`,
      subject: "the product edits",
      noun: "product or variant",
      fingerprint: JSON.stringify(body),
      call: (idempotencyKey) => callAdminApi("/products/bulk-edit", { method: "POST", body, idempotencyKey }),
      ok: "Product changes saved.",
      durable: false,
    });
    if (result?.outcome.kind === "done" || result?.outcome.kind === "pending") setHistory(EMPTY_HISTORY);
  }

  return (
    <>
      <SaveBar gutter="inset" action="cm.product.bulk_edit" dirty={cells > 0} saving={action.busy} onSave={save}
        onDiscard={() => { setHistory(EMPTY_HISTORY); action.setFeedback(null); }}
        note={`${changedRows} ${changedRows === 1 ? "row" : "rows"} · ${cells} ${cells === 1 ? "cell" : "cells"}`} />
      {error && <div role="alert" className="banner banner-err flex flex-wrap items-center gap-2">{error}
        {hidden.length > 0 && <Button variant="secondary" size="sm" onClick={() => setHidden([])}>Show all columns</Button>}
        {collapsedProducts.size > 0 && <Button variant="secondary" size="sm" onClick={() => setCollapsedProducts(new Set())}>Expand all variants</Button>}
      </div>}

      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] font-semibold tabular-nums text-fg">
            Editing {productCount} {productCount === 1 ? "product" : "products"}
          </span>
          {rows.length > productCount && (
            <span className="text-xs tabular-nums text-muted">
              · {rows.length} rows
            </span>
          )}
          {rangeCount > 1 && bounds && (
            <Button type="button" size="sm" variant="secondary" disabled={action.busy} onClick={fillSelection}>
              Fill {rangeCount} cells in {fields[bounds.field]}
            </Button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!history.past.length || action.busy}
            onClick={undo}
            aria-label="Undo"
            title="Undo (⌘Z)"
            className="px-2"
          >
            <Undo2 className="size-3.5" aria-hidden />
          </Button>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!history.future.length || action.busy}
            onClick={redo}
            aria-label="Redo"
            title="Redo (⇧⌘Z)"
            className="px-2"
          >
            <Redo2 className="size-3.5" aria-hidden />
          </Button>
          <Popover>
            <PopoverTrigger asChild>
              <Button type="button" size="sm" variant="secondary">
                <Columns3 className="size-3.5" aria-hidden />
                Columns ({visible.length}/{columns.length})
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-72 space-y-2.5 p-3 text-xs">
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
                <Input
                  aria-label="Search columns"
                  value={colQuery}
                  onChange={(e) => setColQuery(e.target.value)}
                  placeholder="Search fields"
                  className="h-8 pl-8 text-xs"
                />
              </div>
              <div className="max-h-72 space-y-3 overflow-y-auto pr-1">
                {filteredGroups.length === 0 ? (
                  <p className="py-2 text-center text-muted">No matching fields.</p>
                ) : (
                  filteredGroups.map((g) => (
                    <div key={g.group} className="space-y-1">
                      <p className="font-semibold text-muted">{g.group}</p>
                      {g.fields.map((field) => {
                        const pinned = field === "title";
                        return (
                          <label
                            key={field}
                            className={`flex items-center gap-2 rounded px-1 py-0.5 ${
                              pinned ? "cursor-default text-muted" : "cursor-pointer text-fg hover:bg-hover"
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={pinned || visible.includes(field)}
                              disabled={pinned}
                              onChange={(event) => setHidden(event.target.checked ? hidden.filter((item) => item !== field) : [...hidden, field])}
                            />
                            <span>{fields[field]}</span>
                          </label>
                        );
                      })}
                    </div>
                  ))
                )}
              </div>
              <div className="flex items-center justify-between border-t border-line pt-2">
                <button
                  type="button"
                  disabled={isDefaultColumns}
                  onClick={() => setHidden([...DEFAULT_HIDDEN_COLUMNS])}
                  className="text-xs font-medium text-muted hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                >
                  Reset defaults
                </button>
                {hidden.length > 0 && (
                  <button type="button" onClick={() => setHidden([])} className="text-xs font-medium text-fg underline cursor-pointer">
                    Show all
                  </button>
                )}
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </div>

      {vendorSuggestions.length > 0 && (
        <datalist id={VENDOR_DATALIST_ID}>
          {vendorSuggestions.map((v) => <option key={v} value={v} />)}
        </datalist>
      )}

      <div className="w-full min-w-0 max-w-full overflow-x-auto rounded-[var(--radius-md)] border border-line bg-surface sm:scroll-pl-[260px]">
        <table className="w-full border-collapse text-sm" onKeyDown={onTableKeyDown} aria-label="Bulk product editor">
          <thead className="sticky top-0 z-20 bg-surface-subtle text-left text-xs text-muted">
            <tr className="border-b border-line">
              <th scope="col" className="min-w-[260px] max-w-[340px] border-r border-line bg-surface-subtle px-3 py-2 font-medium sm:sticky sm:left-0 sm:z-30">
                {fields.title}
              </th>
              {extraColumns.map((field) => {
                const isCurrency = CURRENCY_FIELDS.has(field);
                const isNumeric = NUMERIC_FIELDS.has(field);
                return (
                  <th
                    key={field}
                    scope="col"
                    className={`border-l border-line px-3 py-2 font-medium ${columnWidthClass(field)} ${isNumeric && !isCurrency ? "text-right" : ""}`}
                  >
                    {isCurrency && sharedCurrency ? (
                      <div className="flex items-center justify-between gap-2">
                        <span>{fields[field]}</span>
                        <span className="text-[11px] font-normal uppercase tracking-wide text-dim">{sharedCurrency}</span>
                      </div>
                    ) : (
                      fields[field]
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {renderedRows.map(({ row, index, isFirstVariant, variantCount, collapsed }) => (
              <EditorRow
                key={row.variant?.id ?? row.product.id}
                row={row}
                index={index}
                isFirstVariant={isFirstVariant}
                variantCount={variantCount}
                collapsed={collapsed}
                extraColumns={extraColumns}
                categoryOptions={categoryOptions}
                disabled={action.busy}
                edits={edits[index]}
                selection={bounds}
                draggingField={fillDrag?.field ?? null}
                onToggleCollapse={toggleProductCollapsed}
                change={change}
                onSelectCell={onSelectCell}
                onStartFillDrag={onStartFillDrag}
                onHoverFillRow={onHoverFillRow}
                onPasteCell={onPasteCell}
              />
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted">
        Tab across, Enter down, Shift+click or drag cell corner to fill, paste spreadsheet columns.
      </p>
    </>
  );
}
