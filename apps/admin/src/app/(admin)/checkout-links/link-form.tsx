"use client";

import { Disclosure } from "@archwayai/ui/ui";
import { LocalDateTimeField } from "../../../components/local-date-time-field.tsx";
import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { Switch } from "@archwayai/ui/ui";
import { Combobox } from "../../../components/ui/combobox.tsx";
import { ProductThumb } from "../../../components/inv-ui/product-thumb.tsx";
import { mediaPreviewUrl } from "../../../lib/media-list.ts";
import type { ProductListResponse, ProductSummary } from "../../../lib/engine-types.ts";
import { Trash2 } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { useBrowserZone } from "../../../components/use-browser-zone.ts";
import { SaveBar } from "../../../components/save-bar.tsx";
import { BUTTON_SECONDARY } from "../../../components/page.tsx";
import { Card } from "../../../components/ui.tsx";
import { ConfirmDialog } from "../../../components/ui/dialog.tsx";
import { Input } from "../../../components/ui/input.tsx";
import {
  SAMPLE_TIP, usesLabel, blankLinkForm, createLinkBody, linkFormFrom, saveProblem, updateLinkBody, withCreatorSamplePreset, withTitle,
  type CheckoutLinkView, type LinkFormState,
} from "../../../lib/checkout-links.ts";

const inputCls = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg";
const LABEL = "mb-1.5 block text-[13px] font-medium text-fg";
const HINT = "mt-1 text-[13px] text-dim";

type FieldError = { field: string; message: string };

function Problem({ error, field }: { error: FieldError | null; field: string }) {
  if (!error || !(error.field === field || error.field.startsWith(`${field}.`))) return null;
  return <p role="alert" className="mt-1 text-xs text-danger">{error.message}</p>;
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className={LABEL}>{label}</label>
      {children}
      {hint && <p className={HINT}>{hint}</p>}
    </div>
  );
}

export function LinkForm({ mode, link, products = [], next = null, unavailable = false }: {
  products?: ProductSummary[]; next?: string | null; unavailable?: boolean; mode: "create" | "edit"; link?: CheckoutLinkView | undefined }) {
  const [catalog, setCatalog] = useState(products);
  const [cursor, setCursor] = useState(next);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(unavailable);
  const options = catalog.flatMap(product => (product.variants ?? []).flatMap(variant => {
    const value = variant.legacyResourceId;
    if (!value || !/^[1-9]\d{0,18}$/.test(value)) return [];
    const label = variant.title && variant.title !== "Default Title" ? product.title + " · " + variant.title : product.title;
    const image = product.imageUrl ? mediaPreviewUrl(product.imageUrl) : null;
    return [{ value, label, hint: variant.sku ?? undefined, image, leading: <ProductThumb url={image} size={24} /> }];
  }));

  async function loadMore() {
    setLoading(true);
    try {
      const path = "/products?first=100" + (cursor ? "&after=" + encodeURIComponent(cursor) : "");
      const { ok, data } = await callAdminApi<ProductListResponse>(path);
      if (!ok || !data) return setFailed(true);
      setCatalog(current => [...new Map([...current, ...data.products].map(item => [item.id, item])).values()]);
      setCursor(data.pageInfo.nextCursor);
      setFailed(false);
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  }

  const zone = useBrowserZone();
  const formRef = useRef<HTMLFormElement>(null);
  const router = useRouter();
  /** The link as last read or saved: an edit sends what differs from it, at its version. */
  const [current, setCurrent] = useState<CheckoutLinkView | undefined>(link);
  const [s, setS] = useState<LinkFormState>(() => (link ? linkFormFrom(link) : blankLinkForm()));
  const baseline = current ? linkFormFrom(current) : blankLinkForm();
  const dirty = JSON.stringify(s) !== JSON.stringify(baseline);
  const set = (patch: Partial<LinkFormState>) => setS((p) => ({ ...p, ...patch }));
  const sending = useRef(false);
  const [busy, setBusy] = useState<"save" | "toggle" | "delete" | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [fieldError, setFieldError] = useState<FieldError | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const setLine = (i: number, patch: Partial<LinkFormState["lines"][number]>) => set({ lines: s.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) });
  const attributeRows = s.attributes.length ? s.attributes : [{ key: "", value: "" }];
  const setAttribute = (i: number, patch: Partial<LinkFormState["attributes"][number]>) => set({ attributes: attributeRows.map((a, j) => (j === i ? { ...a, ...patch } : a)) });

  /** A refusal from the engine: a taken slug points at the slug, a stale version offers a reload, anything else is shown as sent. */
  function refused(res: { status: number; error: string | null }) {
    const problem = saveProblem(res);
    if (problem.kind === "slug_taken") {
      setFieldError({ field: "slug", message: problem.message });
      setFeedback({ kind: "error", message: problem.message });
    } else if (problem.kind === "stale") {
      setFeedback({ kind: "stale", message: problem.message });
    } else {
      setFeedback({ kind: "error", message: problem.message });
    }
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (sending.current || !dirty) return;
    setFeedback(null);
    setFieldError(null);
    const built = mode === "create" || !current ? createLinkBody(s) : updateLinkBody(s, current);
    if (!built.ok) {
      setFieldError({ field: built.field, message: built.message });
      setFeedback({ kind: "error", message: built.message });
      return;
    }
    if (current && Object.keys(built.body).length === 1) {
      setFeedback({ kind: "ok", message: "No changes to save." });
      return;
    }
    sending.current = true;
    setBusy("save");
    try {
      const res = current
        ? await callAdminApi<CheckoutLinkView>(`/checkout-links/${current.id}`, { method: "PATCH", body: built.body })
        : await callAdminApi<CheckoutLinkView>("/checkout-links", { method: "POST", body: built.body });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok || !res.data) refused(res);
      else if (!current) {
        router.push(`/checkout-links/${res.data.id}`);
        router.refresh();
      } else {
        setCurrent(res.data);
        const saved = linkFormFrom(res.data);
        setS(latest => latest === s ? saved : { ...latest, enabled: saved.enabled });
        setFeedback({ kind: "ok", message: "Checkout link saved." });
        router.refresh();
      }
    } finally {
      sending.current = false;
      setBusy(null);
    }
  }

  async function toggleEnabled() {
    if (!current || sending.current) return;
    setFeedback(null);
    setFieldError(null);
    sending.current = true;
    setBusy("toggle");
    try {
      const enabled = !current.enabled;
      const res = await callAdminApi<CheckoutLinkView>(`/checkout-links/${current.id}`, { method: "PATCH", body: { expectedVersion: current.version, enabled } });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok || !res.data) refused(res);
      else {
        setCurrent(res.data);
        const saved = linkFormFrom(res.data);
        setS(latest => latest === s ? saved : { ...latest, enabled: saved.enabled });
        setFeedback({ kind: "ok", message: res.data.enabled ? "Checkout link enabled." : "Checkout link paused." });
        router.refresh();
      }
    } finally {
      sending.current = false;
      setBusy(null);
    }
  }

  async function handleDelete() {
    if (!current || sending.current) return;
    setFeedback(null);
    sending.current = true;
    setBusy("delete");
    try {
      const res = await callAdminApi(`/checkout-links/${current.id}`, { method: "DELETE" });
      setConfirmDelete(false);
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) refused(res);
      else {
        router.push("/checkout-links");
        router.refresh();
      }
    } finally {
      sending.current = false;
      setBusy(null);
    }
  }

  return (
    <form ref={formRef} onSubmit={handleSubmit} noValidate className="min-w-0 space-y-4">
      <button hidden type="submit" disabled={busy !== null || !dirty} />
      <SaveBar
        secondary={current ? (
            <>
              <button type="button" data-archway-action="cm.checkout_link.delete" disabled={busy !== null} onClick={() => setConfirmDelete(true)} className={BUTTON_SECONDARY}>
                {busy === "delete" ? "Deleting…" : "Delete"}
              </button>
              <button type="button" data-archway-action="cm.checkout_link.update" disabled={busy !== null || dirty} onClick={() => void toggleEnabled()} className={BUTTON_SECONDARY}>
                {busy === "toggle" ? "Saving…" : current.enabled ? "Pause" : "Enable"}
              </button>
            </>
          ) : <Link href="/checkout-links" className={BUTTON_SECONDARY}>Cancel</Link>}
        hideDiscard={!current} alwaysVisible dirty={dirty} saving={busy === "save"} disabled={busy !== null}
        action={current ? "cm.checkout_link.update" : "cm.checkout_link.create"}
        saveLabel={current ? "Save" : "Create link"}
        onSave={() => formRef.current?.requestSubmit()}
        onDiscard={() => { setS(baseline); setFieldError(null); setFeedback(null); }} />
      {current && <p className="text-sm text-muted">Changes apply the next time someone opens this link, including copies already shared. Existing carts stay the same.</p>}
      <ConfirmDialog
        size="regular" open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete checkout link?"
        description="Shared copies of this link will stop working. Carts that already started are still available."
        confirmLabel="Delete link"
        danger
        busy={busy === "delete"}
        onConfirm={() => void handleDelete()}
      >
        {current && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-2 px-4 py-3 text-sm">
          <dt className="text-muted">Link</dt><dd className="text-right [overflow-wrap:anywhere]">{current.title}</dd>
          <dt className="text-muted">Uses</dt><dd className="text-right text-[13px]">{usesLabel(current).replace(" / ", " of ")}</dd>
        </dl>}
      </ConfirmDialog>
      <div className="space-y-4">
        <GovernedFeedback feedback={feedback} />

        <Card title="Link">
          <div className="space-y-4">
            <Field id="cl-title" label="Title" hint="For your team. Shoppers never see it.">
              <input id="cl-title" type="text" value={s.title} maxLength={200} onChange={(e) => setS((p) => (mode === "create" ? withTitle(p, e.target.value) : { ...p, title: e.target.value }))} placeholder="Spring drop bundle" className={inputCls} />
              <Problem error={fieldError} field="title" />
            </Field>
            <Field id="cl-slug" label="Web address" hint={mode === "create" ? <>Choose a short name using lower-case letters, digits and hyphens. Served at <span className="font-mono">/buy/{s.slug || "your-slug"}</span>.</> : "Fixed once the link is made."}>
              <input id="cl-slug" type="text" value={s.slug} readOnly={mode === "edit"} maxLength={80}
                onChange={(e) => set({ slug: e.target.value.toLowerCase(), slugEdited: true })} placeholder="spring-drop" className={inputCls} />
              <Problem error={fieldError} field="slug" />
            </Field>
          </div>
        </Card>

        <Card title="Products" description="The cart this link makes.">
          <div className="space-y-2">
            {s.lines.map((line, i) => (
              <div key={i} className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                  <p className={LABEL}>Product</p>
                  <div className="flex items-center gap-2">
                    {options.find(o => o.value === line.variantLegacyId)?.image && <ProductThumb url={options.find(o => o.value === line.variantLegacyId)?.image ?? null} />}
                    <Combobox ariaLabel={`Line ${i + 1} product`} className="min-w-0 flex-1"
                      value={options.some(o => o.value === line.variantLegacyId) ? line.variantLegacyId : ""}
                      placeholder={line.variantLegacyId ? "Product not loaded" : "Choose product"}
                      searchPlaceholder="Search products" options={options} onChange={variantLegacyId => setLine(i, { variantLegacyId })} />
                  </div>
                </div>
                <label><span className={LABEL}>Quantity</span><Input aria-label={`Line ${i + 1} quantity`} type="number" min={1} value={line.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} className="w-20 shrink-0 text-sm! tabular-nums" /></label>
              </div>
            ))}
            <Disclosure summary="More" openOnError>
              <div className="space-y-2 text-[13px]">
                <p>Variant ID is the number after /ProductVariant/.</p>
                {s.lines.map((line, i) => (
                  <div key={i} className="flex items-end gap-2">
                    <label className="min-w-0 flex-1">Line {i + 1} variant ID
                      <Input aria-label={`Line ${i + 1} variant ID`} inputMode="numeric" value={line.variantLegacyId} onChange={(e) => setLine(i, { variantLegacyId: e.target.value })} placeholder="Variant ID" className="font-mono" />
                    </label>
                    <button type="button" disabled={s.lines.length === 1} onClick={() => set({ lines: s.lines.filter((_, j) => j !== i) })} className={BUTTON_SECONDARY}>
                      Remove line {i + 1}
                    </button>
                  </div>
                ))}
                <button type="button" data-testid="creator-sample-preset" onClick={() => setS(withCreatorSamplePreset)} className="underline underline-offset-4">Apply creator sample preset</button>
                <p className={HINT}>Sets max uses to 1 and adds the creator sample tag. A discount code is still required for a free sample.</p>
                <p className={HINT}>Carts carry tags as the <code>_checkout_link_tags</code> attribute.</p>
              </div>
            </Disclosure>
            {failed && <p role="alert" className="text-xs">Could not load products. Existing selections are unchanged.</p>}
            {(cursor || failed) && <button type="button" className={BUTTON_SECONDARY} disabled={loading} onClick={() => void loadMore()}>
              {loading ? "Loading…" : failed ? "Try again" : "Load more products"}
            </button>}
            <Problem error={fieldError} field="lines" />
            <button type="button" disabled={s.lines.length >= 50} onClick={() => set({ lines: [...s.lines, { variantLegacyId: "", quantity: "1" }] })} className={BUTTON_SECONDARY}>
              Add line
            </button>
          </div>
        </Card>

        <Card title="Discount and limits">
          <div className="space-y-4">
            <Field id="cl-code" label="Discount code (optional)" hint="The code must be one you have under Discounts.">
              <input id="cl-code" type="text" value={s.discountCode} maxLength={255} onChange={(e) => set({ discountCode: e.target.value })} placeholder="CREATORFREE" className={`${inputCls} uppercase`} />
              <Problem error={fieldError} field="discountCode" />
            </Field>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <div className="mb-1 flex items-center justify-between gap-2">
                  <label htmlFor="cl-max" className="text-[13px] font-medium text-fg">Max uses (optional)</label>
                </div>
                <input id="cl-max" type="number" min={1} value={s.maxUses} onChange={(e) => set({ maxUses: e.target.value })} placeholder="No limit" className={`${inputCls} w-40 tabular-nums`} />
                {s.maxUses.trim() !== "" && <p data-testid="sample-tip" className="mt-2 text-[13px] text-fg">{SAMPLE_TIP}</p>}
                <Problem error={fieldError} field="maxUses" />
              </div>
              <div>
                <LocalDateTimeField label="Expires (optional)" inputLabel="Expires (optional)" value={s.expiresAt} onChange={expiresAt => set({ expiresAt })} />
                <p className={HINT}>{zone}. After this date, shared copies stop working.</p>
                <Problem error={fieldError} field="expiresAt" />
              </div>
            </div>
            <p className={HINT}>Quantity and max uses must be between 1 and 2,147,483,647 when set.</p>
            <p className={HINT}>Each opening of the link starts one cart and spends one use, also when the shopper does not buy. A link preview that opens it does too.</p>
          </div>
        </Card>

        <Card title="Cart details" description="Copied onto every cart this link makes.">
          <div className="space-y-4">
            <Field id="cl-note" label="Note (optional)">
              <textarea id="cl-note" rows={1} value={s.note} maxLength={5000} onChange={(e) => set({ note: e.target.value })} className={inputCls + " min-h-9 resize-none"} />
              <Problem error={fieldError} field="note" />
            </Field>
            <Field id="cl-tags" label="Tags (optional)" hint="Separate tags with commas.">
              <input id="cl-tags" type="text" value={s.tags} onChange={(e) => set({ tags: e.target.value })} placeholder="creator-sample, spring" className={inputCls} />
              <Problem error={fieldError} field="tags" />
            </Field>
            <div>
              <div className="space-y-2">
                {attributeRows.map((a, i) => (
                  <div key={i} className="grid grid-cols-[1fr_1fr_auto] items-end gap-2">
                    <label><span className={LABEL}>Attribute name (optional)</span><Input aria-label={`Attribute ${i + 1} key`} value={a.key} onChange={(e) => setAttribute(i, { key: e.target.value })} placeholder="utm_source" /></label>
                    <label><span className={LABEL}>Value</span><Input aria-label={`Attribute ${i + 1} value`} value={a.value} onChange={(e) => setAttribute(i, { value: e.target.value })} placeholder="instagram" /></label>
                    <button type="button" disabled={!s.attributes.length} aria-label={`Remove attribute ${i + 1}`} onClick={() => set({ attributes: s.attributes.filter((_, j) => j !== i) })} className={`${BUTTON_SECONDARY} px-2`}>
                      <Trash2 className="size-3.5" aria-hidden />
                    </button>
                  </div>
                ))}
                <Problem error={fieldError} field="attributes" />
                <div className="flex items-center justify-between gap-2 border-t border-line pt-3">
                  <span className="text-sm font-medium">Custom attributes</span>
                  <button type="button" onClick={() => set({ attributes: [...attributeRows, { key: "", value: "" }] })} className={BUTTON_SECONDARY}>
                    Add attribute
                  </button>
                </div>
                <p className={HINT}>Keys starting <code>_checkout_link</code> are reserved for the link itself.</p>
              </div>
            </div>
          </div>
        </Card>
      </div>

      <div className="space-y-4">
        <Card title="Status">
          <label className="flex items-center justify-between gap-2 text-sm">
            Enabled
            <Switch aria-label="Enabled" checked={s.enabled} disabled={busy !== null || Boolean(current && dirty)}
              onCheckedChange={enabled => current ? void toggleEnabled() : set({ enabled })} />
          </label>
          <p className={HINT}>A paused link cannot start a cart or spend a use.</p>
          {current && <p className={HINT}>Pausing immediately stops everyone with a copy from starting a new cart. {dirty && "Save or discard changes before changing its status."}</p>}
        </Card>
      </div>
    </form>
  );
}
