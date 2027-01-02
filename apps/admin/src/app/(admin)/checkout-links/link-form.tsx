"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../../components/page.tsx";
import { Card } from "../../../components/ui.tsx";
import { ConfirmDialog } from "../../../components/ui/dialog.tsx";
import { Input } from "../../../components/ui/input.tsx";
import {
  SAMPLE_TIP, blankLinkForm, createLinkBody, linkFormFrom, saveProblem, updateLinkBody, withCreatorSamplePreset, withTitle,
  type CheckoutLinkView, type LinkFormState,
} from "../../../lib/checkout-links.ts";

const inputCls = "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-[13px] text-fg disabled:opacity-60";
const LABEL = "mb-1 block text-xs font-medium text-fg";
const HINT = "mt-1 text-xs text-muted";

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

export function LinkForm({ mode, link }: { mode: "create" | "edit"; link?: CheckoutLinkView | undefined }) {
  const router = useRouter();
  /** The link as last read or saved: an edit sends what differs from it, at its version. */
  const [current, setCurrent] = useState<CheckoutLinkView | undefined>(link);
  const [s, setS] = useState<LinkFormState>(() => (link ? linkFormFrom(link) : blankLinkForm()));
  const set = (patch: Partial<LinkFormState>) => setS((p) => ({ ...p, ...patch }));
  const [busy, setBusy] = useState<"save" | "toggle" | "delete" | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [fieldError, setFieldError] = useState<FieldError | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const setLine = (i: number, patch: Partial<LinkFormState["lines"][number]>) => set({ lines: s.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) });
  const setAttribute = (i: number, patch: Partial<LinkFormState["attributes"][number]>) => set({ attributes: s.attributes.map((a, j) => (j === i ? { ...a, ...patch } : a)) });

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
        setS(linkFormFrom(res.data));
        setFeedback({ kind: "ok", message: "Checkout link saved." });
        router.refresh();
      }
    } finally {
      setBusy(null);
    }
  }

  async function toggleEnabled() {
    if (!current) return;
    setFeedback(null);
    setFieldError(null);
    setBusy("toggle");
    try {
      const enabled = !current.enabled;
      const res = await callAdminApi<CheckoutLinkView>(`/checkout-links/${current.id}`, { method: "PATCH", body: { expectedVersion: current.version, enabled } });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok || !res.data) refused(res);
      else {
        setCurrent(res.data);
        set({ enabled: res.data.enabled });
        setFeedback({ kind: "ok", message: enabled ? "Checkout link enabled." : "Checkout link paused. It answers 410 until you enable it." });
        router.refresh();
      }
    } finally {
      setBusy(null);
    }
  }

  async function handleDelete() {
    if (!current) return;
    setFeedback(null);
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
      setBusy(null);
    }
  }

  return (
    <form onSubmit={handleSubmit} noValidate className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title="Delete checkout link?"
        description="Its /buy address will answer 404. Carts it already made are not changed."
        confirmLabel="Delete checkout link"
        danger
        busy={busy === "delete"}
        onConfirm={() => void handleDelete()}
      />
      <div className="space-y-4">
        <GovernedFeedback feedback={feedback} />

        <Card title="Link">
          <div className="space-y-4">
            <Field id="cl-title" label="Title" hint="For your team. Shoppers never see it.">
              <input id="cl-title" type="text" value={s.title} maxLength={200} onChange={(e) => setS((p) => (mode === "create" ? withTitle(p, e.target.value) : { ...p, title: e.target.value }))} placeholder="Spring drop bundle" className={inputCls} />
              <Problem error={fieldError} field="title" />
            </Field>
            <Field id="cl-slug" label="Slug" hint={mode === "create" ? <>Lower-case letters, digits and hyphens. Served at <span className="font-mono">/buy/{s.slug || "your-slug"}</span>.</> : "The slug is fixed once a link exists, so shared links keep working."}>
              <input id="cl-slug" type="text" value={s.slug} readOnly={mode === "edit"} disabled={mode === "edit"} maxLength={80}
                onChange={(e) => set({ slug: e.target.value.toLowerCase(), slugEdited: true })} placeholder="spring-drop" className={`${inputCls} font-mono`} />
              <Problem error={fieldError} field="slug" />
            </Field>
          </div>
        </Card>

        <Card title="Products" description="The cart this link makes. Enter each variant's numeric ID and a quantity.">
          <div className="space-y-2">
            {s.lines.map((line, i) => (
              <div key={i} className="flex items-start gap-2">
                <Input aria-label={`Line ${i + 1} variant ID`} inputMode="numeric" value={line.variantLegacyId} onChange={(e) => setLine(i, { variantLegacyId: e.target.value })} placeholder="Variant ID, e.g. 43695710371862" className="font-mono" />
                <Input aria-label={`Line ${i + 1} quantity`} type="number" min={1} value={line.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} className="w-24 tabular-nums" />
                <button type="button" aria-label={`Remove line ${i + 1}`} disabled={s.lines.length === 1} onClick={() => set({ lines: s.lines.filter((_, j) => j !== i) })} className={`${BUTTON_SECONDARY} px-2`}>
                  <Trash2 className="size-3.5" aria-hidden />
                </button>
              </div>
            ))}
            <Problem error={fieldError} field="lines" />
            <button type="button" disabled={s.lines.length >= 50} onClick={() => set({ lines: [...s.lines, { variantLegacyId: "", quantity: "1" }] })} className={BUTTON_SECONDARY}>
              <Plus className="size-3.5" aria-hidden /> Add variant
            </button>
          </div>
        </Card>

        <Card title="Discount and limits">
          <div className="space-y-4">
            <Field id="cl-code" label="Discount code (optional)" hint="Applied to the cart. The code must exist under Discounts.">
              <input id="cl-code" type="text" value={s.discountCode} maxLength={255} onChange={(e) => set({ discountCode: e.target.value })} placeholder="CREATORFREE" className={`${inputCls} font-mono uppercase`} />
              <Problem error={fieldError} field="discountCode" />
            </Field>
            <div>
              <div className="mb-1 flex items-center justify-between gap-2">
                <label htmlFor="cl-max" className="text-[13px] font-medium text-fg">Max uses (optional)</label>
                <button type="button" data-testid="creator-sample-preset" onClick={() => setS(withCreatorSamplePreset)} className="cursor-pointer text-xs text-fg underline underline-offset-4">Creator $0 sample preset</button>
              </div>
              <input id="cl-max" type="number" min={1} value={s.maxUses} onChange={(e) => set({ maxUses: e.target.value })} placeholder="No limit" className={`${inputCls} w-40 tabular-nums`} />
              <p className={HINT}>Each opening of the link starts one cart and spends one use, whether or not the shopper checks out. A link preview that opens it does too.</p>
              {s.maxUses.trim() !== "" && <p data-testid="sample-tip" className="mt-2 rounded-[var(--radius-sm)] border border-line bg-surface-strong px-3 py-2 text-xs text-fg">{SAMPLE_TIP}</p>}
              <Problem error={fieldError} field="maxUses" />
            </div>
            <Field id="cl-expires" label="Expires (optional)" hint="After this, the link answers 410 Gone.">
              <Input id="cl-expires" type="datetime-local" value={s.expiresAt} onChange={(e) => set({ expiresAt: e.target.value })} className="w-60" />
              <Problem error={fieldError} field="expiresAt" />
            </Field>
          </div>
        </Card>

        <Card title="Cart details" description="Copied onto every cart this link makes.">
          <div className="space-y-4">
            <Field id="cl-note" label="Note (optional)">
              <textarea id="cl-note" rows={3} value={s.note} maxLength={5000} onChange={(e) => set({ note: e.target.value })} className={inputCls} />
              <Problem error={fieldError} field="note" />
            </Field>
            <Field id="cl-tags" label="Tags (optional)" hint="Separated by commas. Carts carry them as the _checkout_link_tags attribute.">
              <input id="cl-tags" type="text" value={s.tags} onChange={(e) => set({ tags: e.target.value })} placeholder="creator-sample, spring" className={inputCls} />
              <Problem error={fieldError} field="tags" />
            </Field>
            <div>
              <p className={LABEL}>Custom attributes (optional)</p>
              <div className="space-y-2">
                {s.attributes.map((a, i) => (
                  <div key={i} className="flex items-start gap-2">
                    <Input aria-label={`Attribute ${i + 1} key`} value={a.key} onChange={(e) => setAttribute(i, { key: e.target.value })} placeholder="utm_source" />
                    <Input aria-label={`Attribute ${i + 1} value`} value={a.value} onChange={(e) => setAttribute(i, { value: e.target.value })} placeholder="instagram" />
                    <button type="button" aria-label={`Remove attribute ${i + 1}`} onClick={() => set({ attributes: s.attributes.filter((_, j) => j !== i) })} className={`${BUTTON_SECONDARY} px-2`}>
                      <Trash2 className="size-3.5" aria-hidden />
                    </button>
                  </div>
                ))}
                <Problem error={fieldError} field="attributes" />
                <button type="button" onClick={() => set({ attributes: [...s.attributes, { key: "", value: "" }] })} className={BUTTON_SECONDARY}>
                  <Plus className="size-3.5" aria-hidden /> Add attribute
                </button>
                <p className={HINT}>Keys starting _checkout_link are reserved for the link itself.</p>
              </div>
            </div>
          </div>
        </Card>
      </div>

      <div className="space-y-4">
        <Card title="Status">
          <label className="flex items-start gap-2 text-[13px] text-fg">
            <input type="checkbox" checked={s.enabled} onChange={(e) => set({ enabled: e.target.checked })} className="mt-0.5 size-4 rounded border-line-strong" />
            <span>Enabled<span className="block text-xs text-muted">A paused link answers 410 and spends no use.</span></span>
          </label>
        </Card>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {current && (
            <>
              <button type="button" data-archway-action="cm.checkout_link.delete" disabled={busy !== null} onClick={() => setConfirmDelete(true)} className={`${BUTTON_SECONDARY} text-danger`}>
                {busy === "delete" ? "Deleting…" : "Delete"}
              </button>
              <button type="button" data-archway-action="cm.checkout_link.update" disabled={busy !== null} onClick={() => void toggleEnabled()} className={BUTTON_SECONDARY}>
                {busy === "toggle" ? "Saving…" : current.enabled ? "Pause" : "Enable"}
              </button>
            </>
          )}
          <button type="submit" data-archway-action={current ? "cm.checkout_link.update" : "cm.checkout_link.create"} disabled={busy !== null} className={BUTTON_PRIMARY}>
            {busy === "save" ? "Saving…" : current ? "Save changes" : "Create checkout link"}
          </button>
        </div>
      </div>
    </form>
  );
}
