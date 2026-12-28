"use client";

import { Disclosure } from "@archwayai/ui/ui";
import { requestLeave } from "../../../../components/save-bar.tsx";
import type { OrderDetailResponse } from "../../../../lib/engine-types.ts";
import { slipDestination } from "./preview.ts";
import { EditorPanel } from "../../../../components/editor-panel.tsx";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { unknownOutcomeMessage } from "../../../../lib/settings-write.ts";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { inputClass, primaryButton, secondaryButton } from "../../../../components/fulfillment-ui.tsx";
import { StatusBadge } from "../../../../components/ui.tsx";
import type { PackingSlipTemplateView } from "../../../../lib/fulfillment-types.ts";

const VARIABLES: [string, string][] = [
  ["shop.name, shop.email, shop.logo_url", "Your shop's name, contact email and logo"],
  ["order.name, order.created_at, order.email, order.phone, order.note", "The order"],
  ["order.shipping_address.name, .address1, .address2, .city, .province_code, .zip, .country_code", "Where it goes"],
  ["order.shipping_method.title, order.delivery_method, order.delivery_instructions", "How it goes"],
  ["location.name, location.address.address1, .city, .province_code, .zip, .country_code", "The location that packs it"],
  ["fulfillment_order.status, fulfillment_order.on_hold", "Whether it can ship"],
  ["line_items: title, variant_title, sku, quantity", "What is left to pack"],
];

function OrderPreview({ detail }: { detail: OrderDetailResponse }) {
  const destination = slipDestination(detail.order.shippingAddress);
  return <>
    <div className="rounded-[var(--radius-md)] border border-line text-[13px]">
      <dl className="space-y-3 px-4 py-3">
        {[["Order", detail.order.number], ["Ship to", destination.name], ["Address", destination.address]].map(([label, value]) =>
          <div key={label} className="flex justify-between gap-3"><dt className="shrink-0 text-muted">{label}</dt><dd className="break-words text-right">{value}</dd></div>)}
      </dl>
      <ul className="space-y-3 border-t border-line px-4 py-3">
        {detail.lines.filter(line => line.requiresShipping).map(line =>
          <li key={line.id} className="flex justify-between gap-3"><span className="text-muted">{[line.productTitle, line.variantTitle].filter(Boolean).join(", ")}</span>{line.quantity}</li>)}
      </ul>
    </div>
    <p className="text-xs text-muted">Order quantities are shown here. Print preview uses the saved template and groups items by packing location.</p>
  </>;
}

export function PackingSlipEditor({ shopName, template, previewOrder }: { shopName: string; template: PackingSlipTemplateView; previewOrder: number | null }) {
  const router = useRouter();
  const [detail, setDetail] = useState<OrderDetailResponse | null>(null);
  const [problem, setProblem] = useState("");
  async function preview() {
    setBusy("preview");
    setProblem("");
    const result = await callAdminApi<OrderDetailResponse>("/orders/" + previewOrder).catch(() => null);
    setBusy(null);
    if (!result?.ok || !result.data) setProblem(result?.error || "The order could not be loaded.");
    else setDetail(result.data);
  }
  const [body, setBody] = useState(template.body);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const dirty = body !== template.body;

  async function call(name: string, fn: () => ReturnType<typeof callAdminApi>, success: string, after?: () => void) {
    setFeedback(null);
    setBusy(name);
    try {
      const res = await fn().catch(() => null);
      if (!res) setFeedback({ kind: "error", message: unknownOutcomeMessage(false) });
      else if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: (res.data as { userErrors?: { message: string }[] } | null)?.userErrors?.[0]?.message ?? res.error ?? "That did not work." });
      else {
        setFeedback({ kind: "ok", message: success });
        after?.();
        router.refresh();
      }
    } finally {
      setBusy(null);
    }
  }

  function save(e: FormEvent) {
    e.preventDefault();
    void call("save", () => callAdminApi("/packing-slip-template", { method: "PUT", body: { body, ...(template.version > 0 ? { expectedVersion: template.version } : {}) } }), "Template saved.");
  }

  return (
    <EditorPanel title="Packing slip preview" back="/settings/shipping" dirty={dirty} busy={busy !== null}
      footer={<div className="flex flex-wrap gap-2">
        <button type="button" className={secondaryButton} disabled={busy !== null} onClick={() => requestLeave(() => router.push("/settings/shipping"))}>Close</button>
        {previewOrder !== null && <a className={secondaryButton} href={`/api/packing-slips?orders=${previewOrder}`} target="_blank" rel="noreferrer">Print preview</a>}
        <button type="submit" form="slip-template" className={primaryButton} disabled={!dirty || busy !== null}>
          {busy === "save" ? "Saving…" : "Save template"}
        </button>
      </div>}>
      <h3 className="text-sm font-medium">{shopName}</h3>
      {problem && <p role="alert" className="text-sm text-danger">{problem}</p>}
      {detail && detail.order.number === previewOrder ? <OrderPreview detail={detail} /> : previewOrder !== null && (
        <button type="button" onClick={preview} disabled={busy !== null} className={secondaryButton}>
          {busy === "preview" ? "Loading…" : problem ? "Try again" : `Preview with order #${previewOrder}`}
        </button>
      )}
      <GovernedFeedback feedback={feedback} />
      <p className="text-xs text-muted">Save the template before printing changes. Staff need owner approval. Only images from your files or inline images print. Links, scripts, forms and external styles are removed.</p>
      <Disclosure summary="For developers" openOnError open={dirty || undefined}>
        <div className="space-y-3">
          <StatusBadge label={template.isDefault ? "Built-in template" : "Your template"} tone={template.isDefault ? "neutral" : "info"} />
          <form id="slip-template" onSubmit={save} className="space-y-3" aria-label="Packing slip template">
            <label htmlFor="slip-body" className="block text-xs font-medium">
              Template
            </label>
            <textarea id="slip-body" className={`${inputClass} min-h-16 w-full font-mono text-xs`} spellCheck={false} value={body} onChange={(e) => setBody(e.target.value)} />
            <div className="flex flex-wrap gap-2">
              {dirty && (
                <button type="button" className={secondaryButton} onClick={() => setBody(template.body)}>
                  Discard
                </button>
              )}
              <button type="button" className={secondaryButton} disabled={busy !== null} onClick={() => setBody(template.defaultBody)}>
                Load the built-in template
              </button>
              {!template.isDefault && (
                <button type="button" className={secondaryButton} disabled={busy !== null} onClick={() => window.confirm("Replace the saved packing slip and any unsaved edits with the built-in template?") && call("reset", () => callAdminApi("/packing-slip-template", { method: "DELETE" }), "Back to the built-in template.", () => setBody(template.defaultBody))}>
                  {busy === "reset" ? "Resetting…" : "Use the built-in template"}
                </button>
              )}
            </div>
          </form>
          <h3 className="text-sm font-medium">What you can use</h3>
        <dl className="space-y-3 text-xs">
          {VARIABLES.map(([name, what]) => (
            <div key={name}>
              <dt className="font-mono text-fg">{name}</dt>
              <dd className="text-muted">{what}</dd>
            </div>
          ))}
        </dl>
        </div>
      </Disclosure>
    </EditorPanel>
  );
}
