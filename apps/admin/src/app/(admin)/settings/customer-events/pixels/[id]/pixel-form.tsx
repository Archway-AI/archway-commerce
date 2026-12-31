"use client";

import { ConfirmDialog } from "../../../../../../components/ui/dialog.tsx";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { CheckCircle2, AlertTriangle, XCircle, Play } from "lucide-react";
import { callAdminApi } from "../../../../../../components/admin-api.ts";
import { CheckboxRow, Field, RadioGroup, SaveNotice, SelectInput, TextInput, saveSettings, saveVersioned, useHeldVersions, useSettingsForm, type SaveOutcome } from "../../../../../../components/settings-kit.tsx";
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
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testEvent, setTestEvent] = useState("checkout_completed");
  const [testDomain, setTestDomain] = useState("");
  const [testConsent, setTestConsent] = useState({ analytics: true, marketing: true, preferences: false, saleOfData: false });
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    wouldFire: boolean;
    eventName: string;
    subscribedEvents: string[];
    syntaxError: string | null;
    checks: { id: string; label: string; status: "pass" | "warn" | "fail"; detail: string }[];
  } | null>(null);

  async function runPixelTest() {
    if (!pixel) return;
    setTesting(true);
    setTestError(null);
    try {
      const res = await callAdminApi<NonNullable<typeof testResult>>(`/custom-pixels/${pixel.id}/test`, {
        method: "POST",
        body: {
          eventName: testEvent,
          ...(testDomain.trim() ? { domain: testDomain.trim() } : {}),
          consent: testConsent,
        },
      });
      if (!res.ok || !res.data) {
        setTestError(res.error ?? "Could not run pixel test.");
      } else {
        setTestResult(res.data);
      }
    } finally {
      setTesting(false);
    }
  }

  const run = async (path: string, method: "POST" | "DELETE") => {
    if (!pixel) return;
    setBusy(true);
    try {
      if (method === "DELETE") {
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
              <Button type="button" variant="destructive" disabled={busy} onClick={() => setConfirmDelete(true)}>Delete</Button>
            </div>
          }
        >
          <ConfirmDialog
            open={confirmDelete}
            onOpenChange={setConfirmDelete}
            title={`Delete ${pixel.name}?`}
            description="The pixel stops running at checkout immediately and cannot be restored."
            confirmLabel="Delete pixel"
            danger
            busy={busy}
            onConfirm={async () => {
              await run(`/custom-pixels/${pixel.id}`, "DELETE");
              setConfirmDelete(false);
            }}
          />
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

      {pixel && (
        <SectionCard
          title="Test pixel"
          description="Simulate a storefront or checkout event against this saved pixel's syntax, privacy rules, and allowed domains."
          actions={
            <Button type="button" size="sm" variant="secondary" disabled={testing || form.dirty} onClick={() => void runPixelTest()} data-testid="run-pixel-test">
              <Play className="mr-1.5 size-3.5" aria-hidden />
              {testing ? "Testing..." : "Run test"}
            </Button>
          }
        >
          {form.dirty && <p className="mb-2 text-xs text-muted">Save your changes before testing.</p>}
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id="test-pixel-event" label="Sample event">
              <SelectInput
                id="test-pixel-event"
                value={testEvent}
                onChange={setTestEvent}
                options={[
                  { value: "checkout_completed", label: "checkout_completed" },
                  { value: "checkout_started", label: "checkout_started" },
                  { value: "payment_info_submitted", label: "payment_info_submitted" },
                  { value: "product_added_to_cart", label: "product_added_to_cart" },
                  { value: "page_viewed", label: "page_viewed" },
                ]}
              />
            </Field>
            <Field id="test-pixel-domain" label="Test outbound domain (optional)">
              <TextInput id="test-pixel-domain" value={testDomain} onChange={setTestDomain} placeholder="connect.facebook.net" />
            </Field>
          </div>
          <div className="mt-3 flex flex-wrap gap-4">
            <CheckboxRow id="test-consent-analytics" checked={testConsent.analytics} onChange={(x) => setTestConsent((c) => ({ ...c, analytics: x }))} label="Analytics consent" />
            <CheckboxRow id="test-consent-marketing" checked={testConsent.marketing} onChange={(x) => setTestConsent((c) => ({ ...c, marketing: x }))} label="Marketing consent" />
            <CheckboxRow id="test-consent-preferences" checked={testConsent.preferences} onChange={(x) => setTestConsent((c) => ({ ...c, preferences: x }))} label="Preferences consent" />
          </div>
          {testError && <p role="alert" className="mt-3 text-xs text-danger">{testError}</p>}
          {testResult && (
            <div className="mt-3 space-y-2 rounded-[var(--radius-md)] border border-line bg-bg p-3 text-xs" data-testid="pixel-test-results">
              <p className="font-semibold text-fg">
                {testResult.wouldFire
                  ? `Ready to fire on ${testResult.eventName}`
                  : `Would not fire on ${testResult.eventName}`}
              </p>
              <ul className="space-y-1.5">
                {testResult.checks.map((c) => (
                  <li key={c.id} className="flex items-start gap-2">
                    {c.status === "pass" ? (
                      <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-fg" aria-hidden />
                    ) : c.status === "warn" ? (
                      <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-muted" aria-hidden />
                    ) : (
                      <XCircle className="mt-0.5 size-3.5 shrink-0 text-danger" aria-hidden />
                    )}
                    <div>
                      <span className="font-medium text-fg">{c.label}: </span>
                      <span className="text-muted">{c.detail}</span>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </SectionCard>
      )}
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
