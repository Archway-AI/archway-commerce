"use client";

import { useMemo, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../components/page.tsx";
import { Card } from "../../../components/ui.tsx";
import { Combobox } from "../../../components/ui/combobox.tsx";
import { ConfirmDialog } from "../../../components/ui/dialog.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";
import {
  BUNDLE_STATUSES,
  MAX_BUNDLE_COMPONENTS,
  blankBundleForm,
  buildCreateBundleBody,
  buildUpdateBundleBody,
  optionSelectionsForProduct,
  type BundleComponentForm,
  type BundleFormState,
  type BundleStatus,
} from "../../../lib/bundle-form.ts";
import type { BundleView, ProductDetail, ProductListResponse, ProductSummary } from "../../../lib/engine-types.ts";
import { formatMoney } from "../../../lib/format.ts";

const FIELD = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg";
const LABEL = "mb-1 block text-xs font-medium text-fg";

function productOptionLabel(p: ProductSummary, currency: string): string {
  const firstPrice = p.variants?.[0]?.priceMinor;
  const priceText = firstPrice !== undefined ? ` (${formatMoney(firstPrice, p.variants?.[0]?.currency ?? currency)})` : "";
  return `${p.title}${priceText}`;
}

export function BundleForm({
  mode,
  currency,
  products: initialProducts,
  excludedProductIds = [],
  bundle,
  initialState,
  initialProductDetails = {},
}: {
  mode: "create" | "edit";
  currency: string;
  products: ProductSummary[];
  excludedProductIds?: readonly string[];
  bundle?: BundleView;
  initialState?: BundleFormState;
  initialProductDetails?: Record<string, ProductDetail>;
}) {
  const router = useRouter();
  const [form, setForm] = useState<BundleFormState>(() => initialState ?? blankBundleForm());
  const [catalog, setCatalog] = useState<ProductSummary[]>(initialProducts);
  const [details, setDetails] = useState<Record<string, ProductDetail>>(initialProductDetails);
  const [loadingProductId, setLoadingProductId] = useState<string | null>(null);
  const [componentsDirty, setComponentsDirty] = useState(mode === "create");
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const excluded = useMemo(() => new Set(excludedProductIds), [excludedProductIds]);

  const productOptions = useMemo(() => {
    const byId = new Map<string, ProductSummary>();
    for (const p of catalog) {
      if (excluded.has(p.id)) continue;
      byId.set(p.id, p);
    }
    for (const d of Object.values(details)) {
      if (!excluded.has(d.id) && !byId.has(d.id)) byId.set(d.id, d);
    }
    return [...byId.values()].map((p) => ({
      value: p.id,
      label: productOptionLabel(p, currency),
      hint: p.variants && p.variants.length > 1 ? `${p.variants.length} variants` : p.variants?.[0]?.sku ?? undefined,
    }));
  }, [catalog, details, excluded, currency]);

  function handleSearchProducts(query: string) {
    if (searchTimer.current) clearTimeout(searchTimer.current);
    const trimmed = query.trim();
    searchTimer.current = setTimeout(async () => {
      const qs = new URLSearchParams({ first: "50" });
      if (trimmed) qs.set("q", trimmed);
      const res = await callAdminApi<ProductListResponse>(`/products?${qs.toString()}`);
      if (res.ok && res.data?.products) {
        setCatalog((prev) => {
          const map = new Map(prev.map((p) => [p.id, p]));
          for (const p of res.data!.products) map.set(p.id, p);
          return [...map.values()];
        });
      }
    }, 200);
  }

  async function ensureProductDetail(productId: string): Promise<ProductDetail | null> {
    if (!productId) return null;
    if (details[productId]) return details[productId]!;
    setLoadingProductId(productId);
    try {
      const res = await callAdminApi<ProductDetail>(`/products/${encodeURIComponent(productId)}`);
      if (res.ok && res.data) {
        setDetails((prev) => ({ ...prev, [productId]: res.data! }));
        return res.data;
      }
      return null;
    } finally {
      setLoadingProductId((cur) => (cur === productId ? null : cur));
    }
  }

  function updateComponent(key: number, updater: (comp: BundleComponentForm) => BundleComponentForm) {
    setComponentsDirty(true);
    setForm((prev) => ({
      ...prev,
      components: prev.components.map((c) => (c.key === key ? updater(c) : c)),
    }));
  }

  async function handleSelectProduct(key: number, productId: string) {
    setComponentsDirty(true);
    setForm((prev) => ({
      ...prev,
      components: prev.components.map((c) => (c.key === key ? { ...c, productId, variantId: "", optionSelections: [] } : c)),
    }));
    if (!productId) return;
    const detail = await ensureProductDetail(productId);
    if (!detail?.options) return;
    const selections = optionSelectionsForProduct(detail.options);
    setForm((prev) => ({
      ...prev,
      components: prev.components.map((c) => (c.key === key && c.productId === productId ? { ...c, optionSelections: selections } : c)),
    }));
  }

  function handleSelectVariant(key: number, productId: string, variantId: string) {
    const detail = details[productId];
    if (!detail?.options) {
      updateComponent(key, (c) => ({ ...c, variantId }));
      return;
    }
    const variant = variantId ? detail.variants?.find((v) => v.id === variantId) ?? null : null;
    const selections = optionSelectionsForProduct(detail.options, variant);
    updateComponent(key, (c) => ({ ...c, variantId, optionSelections: selections }));
  }

  function toggleOptionValue(key: number, optionId: string, value: string) {
    updateComponent(key, (c) => ({
      ...c,
      variantId: "",
      optionSelections: c.optionSelections.map((sel) => {
        if (sel.componentOptionId !== optionId) return sel;
        const exists = sel.values.includes(value);
        const nextValues = exists ? sel.values.filter((v) => v !== value) : [...sel.values, value];
        return { ...sel, values: nextValues };
      }),
    }));
  }

  function setOptionBundleName(key: number, optionId: string, name: string) {
    updateComponent(key, (c) => ({
      ...c,
      optionSelections: c.optionSelections.map((sel) => (sel.componentOptionId === optionId ? { ...sel, name } : sel)),
    }));
  }

  function addComponent() {
    if (form.components.length >= MAX_BUNDLE_COMPONENTS) return;
    const nextKey = Math.max(0, ...form.components.map((c) => c.key)) + 1;
    setComponentsDirty(true);
    setForm((prev) => ({
      ...prev,
      components: [...prev.components, { key: nextKey, productId: "", variantId: "", quantity: "1", optionSelections: [] }],
    }));
  }

  function removeComponent(key: number) {
    setComponentsDirty(true);
    setForm((prev) => ({
      ...prev,
      components: prev.components.filter((c) => c.key !== key),
    }));
  }

  const estimatedComponentSumMinor = useMemo(() => {
    let total = 0;
    let known = false;
    for (const c of form.components) {
      if (!c.productId) continue;
      const qty = Number.parseInt(c.quantity, 10);
      if (!Number.isFinite(qty) || qty < 1) continue;
      const detail = details[c.productId];
      const summary = catalog.find((p) => p.id === c.productId);
      const pickedVariant = c.variantId ? (detail?.variants ?? summary?.variants)?.find((v) => v.id === c.variantId) : undefined;
      const unit = pickedVariant?.priceMinor ?? detail?.variants?.[0]?.priceMinor ?? summary?.variants?.[0]?.priceMinor;
      if (unit !== undefined) {
        total += Number(unit) * qty;
        known = true;
      }
    }
    return known ? total : null;
  }, [form.components, details, catalog]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setFeedback(null);
    const built =
      mode === "edit" && bundle
        ? buildUpdateBundleBody(form, currency, bundle.product.version, { includeComponents: componentsDirty })
        : buildCreateBundleBody(form, currency);
    if (!built.ok) {
      setFeedback({ kind: "error", message: built.error });
      return;
    }

    setBusy("save");
    try {
      const path = mode === "edit" && bundle ? `/bundles/${bundle.product.id}` : "/bundles";
      const res = await callAdminApi<BundleView>(path, {
        method: mode === "edit" ? "PATCH" : "POST",
        body: built.body,
        idempotencyKey: `ui-bundle-${mode}-${crypto.randomUUID()}`,
      });
      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
      } else if (!res.ok) {
        if (res.status === 409 && res.error?.toLowerCase().includes("version")) {
          setFeedback({ kind: "stale", message: res.error });
        } else {
          setFeedback({ kind: "error", message: res.error ?? `Could not ${mode === "edit" ? "save" : "create"} bundle.` });
        }
      } else if (mode === "create") {
        const createdId = res.data?.product?.id;
        router.push(createdId ? `/bundles/${createdId}` : "/bundles");
        router.refresh();
      } else {
        setComponentsDirty(false);
        setFeedback({ kind: "ok", message: "Bundle saved." });
        router.refresh();
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleDelete() {
    if (!bundle) return;
    setFeedback(null);
    setBusy("delete");
    try {
      const res = await callAdminApi(
        `/bundles/${bundle.product.id}?expectedVersion=${encodeURIComponent(String(bundle.product.version))}`,
        {
          method: "DELETE",
          idempotencyKey: `ui-bundle-delete-${bundle.product.id}-${bundle.product.version}`,
        },
      );
      setConfirmDelete(false);
      if (res.pending) {
        setFeedback({ kind: "pending", ...res.pending });
      } else if (!res.ok) {
        if (res.status === 409 && res.error?.toLowerCase().includes("version")) {
          setFeedback({ kind: "stale", message: res.error });
        } else {
          setFeedback({ kind: "error", message: res.error ?? "Could not delete bundle." });
        }
      } else {
        router.push("/bundles");
        router.refresh();
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      {bundle && (
        <ConfirmDialog
          open={confirmDelete}
          onOpenChange={setConfirmDelete}
          title={`Delete ${bundle.product.title}?`}
          description="This permanently deletes the bundle product. Bundles that have already been ordered cannot be deleted — archive them instead."
          confirmLabel="Delete bundle"
          danger
          busy={busy === "delete"}
          onConfirm={() => void handleDelete()}
        />
      )}

      <GovernedFeedback feedback={feedback} />

      <div className="grid gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="space-y-5">
          <Card title="Bundle details">
            <div className="space-y-4">
              <div>
                <label htmlFor="bundle-title" className={LABEL}>Title</label>
                <input
                  id="bundle-title"
                  aria-label="Bundle title"
                  type="text"
                  required
                  maxLength={255}
                  value={form.title}
                  onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                  placeholder="Starter kit"
                  className={FIELD}
                />
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="bundle-handle" className={LABEL}>
                    Handle <span className="font-normal text-muted">(optional)</span>
                  </label>
                  <input
                    id="bundle-handle"
                    aria-label="Bundle handle"
                    type="text"
                    value={form.handle}
                    onChange={(e) => setForm((f) => ({ ...f, handle: e.target.value.toLowerCase() }))}
                    placeholder="starter-kit"
                    className={`${FIELD} font-mono`}
                  />
                </div>
                <div>
                  <label htmlFor="bundle-price" className={LABEL}>
                    Bundle price ({currency}) <span className="font-normal text-muted">(optional)</span>
                  </label>
                  <input
                    id="bundle-price"
                    aria-label="Bundle price"
                    type="text"
                    inputMode="decimal"
                    value={form.price}
                    onChange={(e) => setForm((f) => ({ ...f, price: e.target.value }))}
                    placeholder="Auto-sum components"
                    className={`${FIELD} tabular-nums`}
                  />
                  <p className="mt-1 text-xs text-muted">
                    {estimatedComponentSumMinor !== null
                      ? `Leave blank to price at the component sum (${formatMoney(estimatedComponentSumMinor, currency)}).`
                      : "Leave blank to sum component prices automatically."}
                  </p>
                </div>
              </div>
            </div>
          </Card>

          <Card
            title="Components"
            description="Choose the products and quantities included in each unit of this bundle. Inventory is calculated automatically from component stock."
          >
            <div className="space-y-3">
              {form.components.map((comp, index) => {
                const detail = comp.productId ? details[comp.productId] : undefined;
                const variants = detail?.variants ?? [];
                const isLoading = loadingProductId === comp.productId && !detail;
                return (
                  <div
                    key={comp.key}
                    data-testid="bundle-component-row"
                    className="space-y-3 rounded-[var(--radius-md)] border border-line bg-surface p-3"
                  >
                    <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_6.5rem_auto]">
                      <div>
                        <label className={LABEL}>Product {index + 1}</label>
                        <Combobox
                          ariaLabel={`Component ${index + 1} product`}
                          value={comp.productId}
                          onChange={(nextId) => void handleSelectProduct(comp.key, nextId)}
                          options={productOptions}
                          onSearch={handleSearchProducts}
                          placeholder="Select a component product…"
                          searchPlaceholder="Search products…"
                        />
                      </div>
                      <div>
                        <label htmlFor={`bundle-qty-${comp.key}`} className={LABEL}>Quantity</label>
                        <input
                          id={`bundle-qty-${comp.key}`}
                          aria-label={`Component ${index + 1} quantity`}
                          type="number"
                          min={1}
                          step={1}
                          value={comp.quantity}
                          onChange={(e) => updateComponent(comp.key, (c) => ({ ...c, quantity: e.target.value }))}
                          className={`${FIELD} tabular-nums`}
                        />
                      </div>
                      <div className="flex items-end">
                        <button
                          type="button"
                          aria-label={`Remove component ${index + 1}`}
                          disabled={form.components.length <= 1}
                          onClick={() => removeComponent(comp.key)}
                          className={`${BUTTON_SECONDARY} px-2`}
                        >
                          <Trash2 className="size-3.5" aria-hidden />
                        </button>
                      </div>
                    </div>

                    {isLoading && <p className="text-xs text-muted">Loading variants and options…</p>}

                    {variants.length > 1 && (
                      <div className="space-y-2 border-t border-line pt-2.5">
                        <div>
                          <label className={LABEL}>Variant selection</label>
                          <SimpleSelect
                            ariaLabel={`Component ${index + 1} variant`}
                            value={comp.variantId || "__all__"}
                            onValueChange={(v) => handleSelectVariant(comp.key, comp.productId, v === "__all__" ? "" : v)}
                            options={[
                              { value: "__all__", label: "Map product options across bundle variants" },
                              ...variants.map((v) => ({
                                value: v.id,
                                label: `${v.title ?? "Default"}${v.sku ? ` (${v.sku})` : ""}${v.priceMinor !== undefined ? ` — ${formatMoney(v.priceMinor, currency)}` : ""}`,
                              })),
                            ]}
                          />
                        </div>

                        {comp.optionSelections.length > 0 && (
                          <div className="space-y-2">
                            {comp.optionSelections.map((sel) => (
                              <div key={sel.componentOptionId} className="rounded-[var(--radius-sm)] border border-line bg-bg p-2.5">
                                <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                                  <span className="text-xs font-medium text-fg">Option: {sel.optionName}</span>
                                  <label className="flex items-center gap-1.5 text-xs text-muted">
                                    Bundle option name
                                    <input
                                      type="text"
                                      aria-label={`Bundle option name for ${sel.optionName}`}
                                      value={sel.name}
                                      onChange={(e) => setOptionBundleName(comp.key, sel.componentOptionId, e.target.value)}
                                      className="w-36 rounded-[var(--radius-sm)] border border-line-strong bg-surface px-2 py-0.5 text-xs text-fg"
                                    />
                                  </label>
                                </div>
                                <div className="flex flex-wrap gap-2">
                                  {sel.availableValues.map((val) => {
                                    const checked = sel.values.includes(val);
                                    return (
                                      <label
                                        key={val}
                                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--radius-sm)] border border-line bg-surface px-2 py-1 text-xs text-fg"
                                      >
                                        <input
                                          type="checkbox"
                                          checked={checked}
                                          onChange={() => toggleOptionValue(comp.key, sel.componentOptionId, val)}
                                        />
                                        <span>{val}</span>
                                      </label>
                                    );
                                  })}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}

              <button
                type="button"
                disabled={form.components.length >= MAX_BUNDLE_COMPONENTS}
                onClick={addComponent}
                className={BUTTON_SECONDARY}
              >
                <Plus className="size-3.5" aria-hidden /> Add component
              </button>
            </div>
          </Card>
        </div>

        <div className="space-y-5">
          <Card title="Status">
            <div>
              <label htmlFor="bundle-status" className={LABEL}>Product status</label>
              <SimpleSelect
                id="bundle-status"
                ariaLabel="Bundle status"
                value={form.status}
                onValueChange={(v) => setForm((f) => ({ ...f, status: v as BundleStatus }))}
                options={BUNDLE_STATUSES.map((s) => ({
                  value: s,
                  label: s[0]!.toUpperCase() + s.slice(1),
                }))}
              />
            </div>
          </Card>

          <div className="flex flex-wrap items-center justify-end gap-2">
            {mode === "edit" && bundle && (
              <button
                type="button"
                data-archway-action="cm.bundle.delete"
                disabled={busy !== null}
                onClick={() => setConfirmDelete(true)}
                className={`${BUTTON_SECONDARY} text-danger`}
              >
                {busy === "delete" ? "Deleting…" : "Delete bundle"}
              </button>
            )}
            <button
              type="submit"
              data-archway-action={mode === "edit" ? "cm.bundle.update" : "cm.bundle.create"}
              disabled={busy !== null}
              className={BUTTON_PRIMARY}
            >
              {busy === "save" ? "Saving…" : mode === "edit" ? "Save bundle" : "Create bundle"}
            </button>
          </div>
        </div>
      </div>
    </form>
  );
}
