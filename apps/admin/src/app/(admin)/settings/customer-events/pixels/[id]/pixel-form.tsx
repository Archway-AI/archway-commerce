"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { callAdminApi } from "../../../../../../components/admin-api.ts";
import { CheckboxRow, Field, RadioGroup, SaveNotice, TextInput, saveSettings, saveVersioned, useHeldVersions, useSettingsForm, type SaveOutcome } from "../../../../../../components/settings-kit.tsx";
import { SectionCard } from "../../../../../../components/settings-screen.tsx";
import { SaveBar } from "../../../../../../components/save-bar.tsx";
import { Button } from "../../../../../../components/ui/button.tsx";
import type { CustomPixel } from "../../../../../../lib/settings-types.ts";
import { errorsByField, type UserError } from "../../../../../../lib/settings-form.ts";

// One custom pixel. The form holds every field as the inputs do; the engine parses and checks them on save (the code may not hold
// "</script" or "<!--", a domain must be a plain public host name, a GTM container looks like GTM-XXXXXXX) and names the field it refuses. A new pixel
// starts disconnected: Connect starts it on the checkout. Every write is an owner's; an agent's request waits for an owner to approve it.
type Values = {
  name: string; kind: "custom" | "gtm"; code: string; containerId: string; serverUrl: string; emitGa4Events: boolean;
  permission: "required" | "not_required"; marketing: boolean; preferences: boolean; saleOfData: boolean;
  allowedDomains: string; cookieNames: string;
};

const EXAMPLE = `analytics.subscribe("checkout_completed", (event) => {
  // event.data.checkout holds the order's totals and lines.
});`;

function valuesOf(p: CustomPixel | null): Values {
  return {
    name: p?.name ?? "", kind: p?.kind ?? "custom", code: p?.code ?? "", containerId: p?.gtm?.containerId ?? "", serverUrl: p?.gtm?.serverUrl ?? "",
    emitGa4Events: p?.gtm?.emitGa4Events ?? false, permission: p?.privacy.permission ?? "required", marketing: p?.privacy.marketing ?? true,
    preferences: p?.privacy.preferences ?? false, saleOfData: p?.privacy.saleOfData ?? false,
    allowedDomains: (p?.allowedDomains ?? []).join("\n"), cookieNames: (p?.cookieNames ?? []).join("\n"),
  };
}

const lines = (text: string) => text.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);

/** The body the engine takes: the pixel's fields; for a GTM pixel its container settings and no code. */
function body(v: Values) {
  return {
    name: v.name,
    ...(v.kind === "gtm"
      ? { gtm: { containerId: v.containerId.trim(), serverUrl: v.serverUrl.trim() || null, emitGa4Events: v.emitGa4Events } }
      : { code: v.code }),
    privacy: v.permission === "not_required" ? { permission: "not_required" } : { permission: "required", analytics: true, marketing: v.marketing, preferences: v.preferences, saleOfData: v.saleOfData },
    allowedDomains: lines(v.allowedDomains),
    cookieNames: lines(v.cookieNames),
  };
}

export function PixelForm({ pixel, hasGtm }: { pixel: CustomPixel | null; hasGtm: boolean }) {
  const router = useRouter();
  const { held, onVersion } = useHeldVersions({ pixel: pixel?.version ?? 0 });
  const form = useSettingsForm<Values>(valuesOf(pixel), async (current) => {
    if (!pixel) {
      const { outcome, answer } = await (async () => {
        const res = await callAdminApi<{ id?: string; userErrors?: { field?: string[]; message: string }[] }>("/custom-pixels", { method: "POST", body: { kind: current.kind, ...body(current) } }).catch(() => null);
        if (res?.ok && res.data?.id) return { outcome: { kind: "saved" } as SaveOutcome, answer: res.data.id };
        return { outcome: saveSettingsResult(res), answer: undefined };
      })();
      if (answer) router.replace(`/settings/customer-events/pixels/${answer}`);
      return outcome;
    }
    return saveVersioned(`/custom-pixels/${pixel.id}`, "PATCH", { ...body(current), expectedVersion: held.pixel }, "pixel", onVersion);
  });
  const v = form.values;
  const err = form.fieldErrors;
  const [action, setAction] = useState<SaveOutcome | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (path: string, method: "POST" | "DELETE") => {
    if (!pixel) return;
    setBusy(true);
    try {
      if (method === "DELETE") {
        if (!window.confirm(`Delete ${pixel.name}? It stops on the checkout at once and cannot be restored.`)) return;
        const res = await callAdminApi(path, { method, body: { expectedVersion: held.pixel } }).catch(() => null);
        if (res?.ok) return router.replace("/settings/customer-events");
        return setAction(saveSettingsResult(res));
      }
      const outcome = await saveSettings(path, method, { expectedVersion: held.pixel });
      setAction(outcome);
      if (outcome.kind === "saved") router.refresh();
    } finally { setBusy(false); }
  };

  return (
    <div className="space-y-4">
      <SaveBar dirty={form.dirty} saving={form.busy} onSave={form.submit} onDiscard={form.discard} action={["cm", "pixel", pixel ? "update" : "create"].join(".")} />
      <SaveNotice outcome={form.outcome ?? action} onReload={form.reload} />

      {pixel && (
        <SectionCard
          title={pixel.status === "connected" ? "Connected" : "Not connected"}
          description={pixel.status === "connected" ? "This pixel runs on the checkout and thank-you pages." : "This pixel is saved and does not run. Connect it to start it on the checkout and thank-you pages."}
          actions={
            <div className="flex gap-2">
              {pixel.status === "connected"
                ? <Button type="button" variant="secondary" disabled={busy || form.dirty} onClick={() => run(`/custom-pixels/${pixel.id}/disconnect`, "POST")}>Disconnect</Button>
                : <Button type="button" disabled={busy || form.dirty} onClick={() => run(`/custom-pixels/${pixel.id}/connect`, "POST")}>Connect</Button>}
              <Button type="button" variant="destructive" disabled={busy} onClick={() => run(`/custom-pixels/${pixel.id}`, "DELETE")}>Delete</Button>
            </div>
          }
        >
          {form.dirty ? <p className="text-xs text-muted">Save your changes before you connect or disconnect.</p> : null}
        </SectionCard>
      )}

      <SectionCard title="Pixel">
        <div className="grid gap-3">
          <Field id="pixel-name" label="Name" help="Shown only to you." error={err.name}>
            <TextInput id="pixel-name" value={v.name} onChange={(x) => form.set("name", x)} error={err.name} />
          </Field>
          {!pixel && (
            <RadioGroup name="pixel-kind" legend="Type" value={v.kind} onChange={(x) => form.set("kind", x)} options={[
              { value: "custom", label: "Custom code", help: "JavaScript you write, with Shopify's analytics, browser, init and customerPrivacy objects." },
              ...(hasGtm ? [] : [{ value: "gtm" as const, label: "Google Tag Manager", help: "Your GTM container, with Consent Mode and the checkout events in its dataLayer. One per store." }]),
            ]} />
          )}
        </div>
      </SectionCard>

      {v.kind === "custom" ? (
        <SectionCard title="Code" description='Runs in a sandbox on the checkout and thank-you pages. It cannot read the page, its payment form or its cookies. It may not contain "</script" or "<!--".'>
          <Field id="pixel-code" label="Code" error={err.code}>
            <textarea id="pixel-code" value={v.code} rows={14} spellCheck={false} placeholder={EXAMPLE} onChange={(e) => form.set("code", e.target.value)} aria-invalid={err.code ? true : undefined}
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 font-mono text-xs text-fg" />
          </Field>
        </SectionCard>
      ) : (
        <SectionCard title="Google Tag Manager" description="Your container loads inside the pixel's sandbox, after Consent Mode defaults that deny everything until the shopper answers. Tags that need custom HTML or custom JavaScript variables do not run there.">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id="pixel-container" label="Container ID" help="Looks like GTM-XXXXXXX." error={err["gtm.containerId"] ?? err.gtm}>
              <TextInput id="pixel-container" value={v.containerId} onChange={(x) => form.set("containerId", x)} error={err["gtm.containerId"]} placeholder="GTM-" />
            </Field>
            <Field id="pixel-server" label="Tagging server (optional)" help="The https address of your server-side tagging server, if you use one." error={err["gtm.serverUrl"]}>
              <TextInput id="pixel-server" value={v.serverUrl} onChange={(x) => form.set("serverUrl", x)} error={err["gtm.serverUrl"]} placeholder="https://" />
            </Field>
          </div>
          <div className="mt-3">
            <CheckboxRow id="pixel-ga4" checked={v.emitGa4Events} onChange={(x) => form.set("emitGa4Events", x)} label="Also send GA4 ecommerce events" help="begin_checkout, add_shipping_info, add_payment_info and purchase, beside the checkout events." />
          </div>
        </SectionCard>
      )}

      <SectionCard title="Domains it may reach" description="The pixel can load scripts and images from these domains and send data to them, and to no other. One per line, such as connect.facebook.net. Wildcards, IP addresses and internal names are refused.">
        <Field id="pixel-domains" label="Domains" error={err.allowedDomains}>
          <textarea id="pixel-domains" value={v.allowedDomains} rows={4} spellCheck={false} onChange={(e) => form.set("allowedDomains", e.target.value)} aria-invalid={err.allowedDomains ? true : undefined}
            className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 font-mono text-xs text-fg" />
        </Field>
        <div className="mt-3">
          <Field id="pixel-cookies" label="Extra cookies (optional)" help="Cookie names beyond the common tracking cookies that the pixel's browser.cookie may read and set, one per line. A name ending in * covers every name that starts with it. Session, consent and payment cookies are never available." error={err.cookieNames}>
            <textarea id="pixel-cookies" value={v.cookieNames} rows={2} spellCheck={false} onChange={(e) => form.set("cookieNames", e.target.value)} aria-invalid={err.cookieNames ? true : undefined}
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 font-mono text-xs text-fg" />
          </Field>
        </div>
      </SectionCard>

      <SectionCard title="Customer privacy" description="What a shopper must agree to before this pixel loads. Analytics consent is always needed, because the checkout makes no events without it.">
        <RadioGroup name="pixel-permission" legend="Permission" value={v.permission} onChange={(x) => form.set("permission", x)} options={[
          { value: "required", label: "Required", help: "The pixel loads once the shopper has agreed to analytics and to each purpose below." },
          { value: "not_required", label: "Not required", help: "The pixel loads with analytics consent alone and never receives the shopper's contact details." },
        ]} />
        {v.permission === "required" && (
          <div className="mt-3 space-y-2">
            <CheckboxRow id="pixel-marketing" checked={v.marketing} onChange={(x) => form.set("marketing", x)} label="Marketing" help="Also lets the pixel receive the shopper's email, phone and addresses." />
            <CheckboxRow id="pixel-preferences" checked={v.preferences} onChange={(x) => form.set("preferences", x)} label="Preferences" />
            <CheckboxRow id="pixel-sale" checked={v.saleOfData} onChange={(x) => form.set("saleOfData", x)} label="Sale of data" />
          </div>
        )}
      </SectionCard>
    </div>
  );
}

/** The SaveOutcome of a create or delete that did not finish: approval, a conflict, or the engine's words and fields. */
function saveSettingsResult(res: Awaited<ReturnType<typeof callAdminApi>> | null): SaveOutcome {
  if (!res) return { kind: "error", message: "We did not hear back. Reload to see whether it was saved.", fields: {} };
  if (res.pending) return { kind: "approval", requestId: res.pending.requestId };
  if (res.status === 409 && /version/i.test(res.error ?? "")) return { kind: "conflict" };
  return { kind: "error", message: res.error ?? "We could not save the pixel.", fields: errorsByField((res.data as { userErrors?: UserError[] } | null)?.userErrors) };
}
