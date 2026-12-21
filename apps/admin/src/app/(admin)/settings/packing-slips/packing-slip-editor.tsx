"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { unknownOutcomeMessage } from "../../../../lib/settings-write.ts";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { inputClass, primaryButton, secondaryButton } from "../../../../components/fulfillment-ui.tsx";
import { Card, StatusBadge } from "../../../../components/ui.tsx";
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

export function PackingSlipEditor({ template, previewOrder }: { template: PackingSlipTemplateView; previewOrder: number | null }) {
  const router = useRouter();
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
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="lg:col-span-2">
        <Card title="Template" actions={<StatusBadge label={template.isDefault ? "Built-in template" : "Your template"} tone={template.isDefault ? "neutral" : "info"} />}>
          <form onSubmit={save} className="space-y-3" aria-label="Packing slip template">
            <GovernedFeedback feedback={feedback} />
            <label htmlFor="slip-body" className="sr-only">
              Liquid template
            </label>
            <textarea id="slip-body" className={`${inputClass} min-h-[24rem] font-mono text-xs`} spellCheck={false} value={body} onChange={(e) => setBody(e.target.value)} />
            <div className="flex flex-wrap gap-2">
              <button type="submit" className={primaryButton} disabled={!dirty || busy !== null}>
                {busy === "save" ? "Saving…" : "Save template"}
              </button>
              {dirty && (
                <button type="button" className={secondaryButton} onClick={() => setBody(template.body)}>
                  Discard
                </button>
              )}
              <button type="button" className={secondaryButton} disabled={busy !== null} onClick={() => setBody(template.defaultBody)}>
                Load the built-in template
              </button>
              {!template.isDefault && (
                <button type="button" className={secondaryButton} disabled={busy !== null} onClick={() => call("reset", () => callAdminApi("/packing-slip-template", { method: "DELETE" }), "Back to the built-in template.", () => setBody(template.defaultBody))}>
                  {busy === "reset" ? "Resetting…" : "Use the built-in template"}
                </button>
              )}
              {previewOrder !== null && (
                <a className={secondaryButton} href={`/api/packing-slips?orders=${previewOrder}`} target="_blank" rel="noreferrer">
                  Preview with order #{previewOrder}
                </a>
              )}
            </div>
            <p className="text-xs text-muted">Save the template, then preview it. A template that does not render is refused with the reason. Only a person can save it, and staff need an owner to approve. A printed slip shows images from your own files or inline images only; links, scripts, forms and styles loaded from another site are removed.</p>
          </form>
        </Card>
      </div>
      <Card title="What you can use">
        <dl className="space-y-3 text-xs">
          {VARIABLES.map(([name, what]) => (
            <div key={name}>
              <dt className="font-mono text-fg">{name}</dt>
              <dd className="text-muted">{what}</dd>
            </div>
          ))}
        </dl>
      </Card>
    </div>
  );
}
