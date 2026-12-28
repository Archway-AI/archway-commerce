"use client";

import { eventLabel } from "../../event-label.ts";
import { Disclosure, SidePanel } from "@archwayai/ui/ui";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { CheckCircle2, AlertTriangle, XCircle } from "lucide-react";
import { callAdminApi } from "../../../../../../components/admin-api.ts";
import { CheckboxRow, Field, RadioGroup, SaveNotice, SelectInput, TextInput, saveSettings, saveVersioned, useHeldVersions, useSettingsForm, type SaveOutcome } from "../../../../../../components/settings-kit.tsx";
import { Pill, SectionCard } from "../../../../../../components/settings-screen.tsx";
import { SettingsSelect } from "../../../../../../components/settings-select.tsx";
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

function sampleLabel(event: string) {
  return event === "checkout_completed" ? "Checkout completed" : eventLabel(event);
}

const samples = ["checkout_completed", "checkout_started", "payment_info_submitted", "product_added_to_cart", "page_viewed"];
const eventNames = samples.map(value => ({ value, label: value }));
const eventChoices = samples.map(value => ({ value, label: sampleLabel(value) }));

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
    clearTest();
    const before = body(valuesOf(pixel));
    const patch = Object.fromEntries(Object.entries(body(current)).filter(([field, value]) =>
      JSON.stringify(value) !== JSON.stringify(before[field as keyof typeof before])));
    return saveVersioned(`/custom-pixels/${pixel.id}`, "PATCH", { ...patch, expectedVersion: held.pixel }, "pixel", onVersion);
  });
  const v = form.values;
  const err = form.fieldErrors;
  const [action, setAction] = useState<SaveOutcome | null>(null);
  const [busy, setBusy] = useState(false);
  const [testOpen, setTestOpen] = useState(false);
  const [testEvent, setTestEvent] = useState("checkout_completed");
  const [testDomain, setTestDomain] = useState("");
  const [testConsent, setTestConsent] = useState({ analytics: true, marketing: true, preferences: false, saleOfData: false });
  const [testing, setTesting] = useState(false);
  const [testError, setTestError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<{
    checkedAt: string;
    ok: boolean;
    wouldFire: boolean;
    eventName: string;
    subscribedEvents: string[];
    syntaxError: string | null;
    checks: { id: string; label: string; status: "pass" | "warn" | "fail"; detail: string }[];
  } | null>(null);

  function clearTest() {
    setTestResult(null);
    setTestError(null);
  }

  function chooseEvent(event: string) {
    setTestEvent(event);
    clearTest();
  }

  function changeConsent(purpose: keyof typeof testConsent, granted: boolean) {
    setTestConsent(current => ({ ...current, [purpose]: granted }));
    clearTest();
  }

  async function runPixelTest() {
    if (!pixel || testing || busy || form.dirty) return;
    setTestResult(null);
    setTesting(true);
    setTestError(null);
    try {
      const res = await callAdminApi<Omit<NonNullable<typeof testResult>, "checkedAt">>(`/custom-pixels/${pixel.id}/test`, {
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
        setTestResult({ ...res.data, checkedAt: new Date().toLocaleTimeString("en-GB", { hour: "numeric", minute: "2-digit", hour12: false }) });
      }
    } catch {
      setTestError("The simulation could not be confirmed. Try again.");
    } finally {
      setTesting(false);
    }
  }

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
      if (outcome.kind === "saved") { clearTest(); router.refresh(); }
    } finally { setBusy(false); }
  };

  return (
    <div className="space-y-4">
      <SaveBar secondary={pixel && (
            <div className="flex gap-2">
              <Button type="button" variant="secondary" disabled={busy || form.dirty} onClick={() => run(`/custom-pixels/${pixel.id}`, "DELETE")}>Delete</Button>
              {pixel.status === "connected"
                ? <Button type="button" variant="secondary" disabled={busy || form.dirty} onClick={() => run(`/custom-pixels/${pixel.id}/disconnect`, "POST")}>Disconnect</Button>
                : <Button type="button" variant="secondary" disabled={busy || form.dirty} onClick={() => run(`/custom-pixels/${pixel.id}/connect`, "POST")}>Connect</Button>}
            </div>
          )} alwaysVisible dirty={form.dirty} saving={form.busy} onSave={form.submit} onDiscard={form.discard} action={["cm", "pixel", pixel ? "update" : "create"].join(".")} />
      <SaveNotice outcome={form.outcome ?? action} onReload={form.reload} />

      <SectionCard title="Pixel" actions={pixel && (
        pixel.status === "connected" ? <Pill tone="success">Connected</Pill> : <Pill>Not connected</Pill>
      )}>
        {pixel && form.dirty && <p className="text-xs text-muted">Save your changes before you connect or disconnect.</p>}
        {pixel?.status === "disconnected" && <p className="text-xs text-muted">Connect this pixel to run it on checkout and thank-you pages.</p>}
        <div className="grid gap-3 sm:grid-cols-2">
          <Field id="pixel-name" label="Name" error={err.name}>
            <TextInput id="pixel-name" value={v.name} onChange={(x) => form.set("name", x)} error={err.name} />
          </Field>
          {pixel && <Field id="pixel-type" label="Type">
            <SettingsSelect id="pixel-type" disabled value={v.kind}>
              <option value="custom">Custom code</option>
              <option value="gtm">Google Tag Manager</option>
            </SettingsSelect>
          </Field>}
          {!pixel && (
            <RadioGroup name="pixel-kind" legend="Type" value={v.kind} onChange={(x) => form.set("kind", x)} options={[
              { value: "custom", label: "Custom code", help: "JavaScript you write, with Shopify's analytics, browser, init and customerPrivacy objects." },
              ...(hasGtm ? [] : [{ value: "gtm" as const, label: "Google Tag Manager", help: "Your GTM container, with Consent Mode and the checkout events in its dataLayer. One per store." }]),
            ]} />
          )}
        </div>
        {v.kind === "custom" ? (
          <Field id="pixel-code" label="Code" error={err.code}>
            <textarea id="pixel-code" value={v.code} rows={Math.min(18, Math.max(3, v.code.split("\n").length))} spellCheck={false} placeholder={EXAMPLE} onChange={(e) => form.set("code", e.target.value)} aria-invalid={err.code ? true : undefined}
              className="block min-h-[84px] max-h-96 w-full resize-none rounded-[var(--radius-sm)] bg-surface-strong [field-sizing:content] px-3.5 py-3 font-mono text-xs leading-5 text-fg" />
          </Field>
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
        <Field id="pixel-domains" label="Domains it may reach" error={err.allowedDomains}>
          <textarea id="pixel-domains" value={v.allowedDomains} rows={Math.max(1, Math.min(8, v.allowedDomains.split("\n").length))} spellCheck={false} onChange={(e) => form.set("allowedDomains", e.target.value)} aria-invalid={err.allowedDomains ? true : undefined}
            className="block min-h-9 max-h-48 w-full resize-none [field-sizing:content] rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg" />
        </Field>
        <p className="text-xs text-muted">
          The sandbox cannot read checkout pages, payment forms or their cookies. Only listed domains can receive data or supply scripts and images.
          Enter one public domain per line. No wildcards, IP addresses or internal names.
          {v.kind === "custom" && ' Code cannot contain "</script" or "<!--".'}
        </p>
        <Disclosure summary="For developers" openOnError>
          <div className="space-y-3 text-xs text-muted">
            <Field id="pixel-cookies" label="Extra cookies (optional)" help="Cookie names beyond the common tracking cookies that the pixel's browser.cookie may read and set, one per line. A name ending in * covers every name that starts with it. Session, consent and payment cookies are never available." error={err.cookieNames}>
              <textarea id="pixel-cookies" value={v.cookieNames} rows={2} spellCheck={false} onChange={(e) => form.set("cookieNames", e.target.value)} aria-invalid={err.cookieNames ? true : undefined}
                className="block min-h-9 max-h-48 w-full resize-none [field-sizing:content] rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg" />
            </Field>
          </div>
        </Disclosure>
      </SectionCard>

      <SectionCard title="Customer privacy">
        <div className="[&_legend]:sr-only">
          <RadioGroup name="pixel-permission" legend="Permission" value={v.permission} onChange={(x) => form.set("permission", x)} options={[
            { value: "required", label: "Required", help: "Loads after the shopper agrees to analytics and each purpose below." },
            { value: "not_required", label: "Not required", help: "Loads with analytics consent alone and never gets the shopper’s contact details." },
          ]} />
        </div>
        {v.permission === "required" && (
          <div className="mt-3 space-y-2">
            <CheckboxRow id="pixel-marketing" checked={v.marketing} onChange={(x) => form.set("marketing", x)} label="Marketing" help="Also lets the pixel receive the shopper's email, phone and addresses." />
            <CheckboxRow id="pixel-preferences" checked={v.preferences} onChange={(x) => form.set("preferences", x)} label="Preferences" />
            <CheckboxRow id="pixel-sale" checked={v.saleOfData} onChange={(x) => form.set("saleOfData", x)} label="Sale of data" />
          </div>
        )}
      </SectionCard>

      {pixel && (
        <SectionCard title="Test pixel">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex min-w-0 max-w-full items-center rounded-[var(--radius-sm)] border border-line-strong pl-3 text-[13px] text-dim [&_button]:border-0 [&_button]:text-[13px] [&_button]:font-medium">
              <label className="shrink-0" htmlFor="sample-event">Example event</label>
              <SelectInput id="sample-event" value={testEvent} options={eventNames} onChange={chooseEvent} />
            </div>
            <Button type="button" variant="secondary" disabled={testing || busy || form.dirty}
              onClick={() => { setTestError(null); setTestOpen(true); }}>Test pixel</Button>
          </div>
          {form.dirty && <p className="text-xs text-muted">Save your changes before testing.</p>}
          {!form.dirty && testResult && (
            <div className="flex items-center justify-between gap-3 text-[13px] text-muted" role="status">
              <Pill tone={testResult.wouldFire ? "success" : "warning"}>
                {`${testResult.wouldFire ? "Would fire" : "Would not fire"} on ${sampleLabel(testResult.eventName)}`}
              </Pill>
              <span>{testResult.checkedAt}</span>
            </div>
          )}
          {testOpen && <SidePanel title="Test pixel" onClose={() => { if (!testing) setTestOpen(false); }}
            footer={<div className="flex w-full justify-end gap-2">
              <Button type="button" variant="secondary" disabled={testing} onClick={() => setTestOpen(false)}>Cancel</Button>
              <Button type="button" disabled={testing || busy || form.dirty} onClick={() => void runPixelTest()} data-testid="run-pixel-test">{testing ? "Testing…" : "Test pixel"}</Button>
            </div>}>
            <fieldset disabled={testing}>
              <div className="grid gap-4">
                <Field id="test-pixel-event" label="Example event">
                  <SelectInput id="test-pixel-event" value={testEvent} onChange={chooseEvent} options={eventChoices} />
                </Field>
                <Field id="test-pixel-domain" label="Domain">
                  <TextInput id="test-pixel-domain" value={testDomain} onChange={value => { setTestDomain(value); clearTest(); }} placeholder="Optional" />
                </Field>
              </div>
              <div className="mt-4 grid gap-4">
                <CheckboxRow id="test-consent-analytics" checked={testConsent.analytics} onChange={(x) => changeConsent("analytics", x)} label="Analytics consent" />
                <CheckboxRow id="test-consent-marketing" checked={testConsent.marketing} onChange={(x) => changeConsent("marketing", x)} label="Marketing consent" />
                <CheckboxRow id="test-consent-preferences" checked={testConsent.preferences} onChange={(x) => changeConsent("preferences", x)} label="Preferences consent" />
              </div>
            </fieldset>
            <p className="mt-4 text-xs text-muted">Simulation only. No live event is sent. Checks the saved pixel’s syntax, privacy rules and allowed domains.</p>
            {testError && <p role="alert" className="mt-3 text-xs text-danger">{testError}</p>}
            {testResult && (
              <div className="mt-3 space-y-2 rounded-[var(--radius-md)] border border-line bg-bg p-3 text-[13px]" data-testid="pixel-test-results">
                <p className="font-semibold text-fg">
                  {testResult.wouldFire
                    ? `Ready to fire on ${sampleLabel(testResult.eventName)}`
                    : `Would not fire on ${sampleLabel(testResult.eventName)}`}
                </p>
                <ul className="space-y-1.5">
                  {testResult.checks.map(c => {
                    const event = sampleLabel(testResult.eventName);
                    const label = c.id === "domain" ? "Domains it may reach" : c.id === "subscription" ? event : c.label;
                    let detail = c.detail;
                    if (c.id === "domain") {
                      detail = c.status === "pass" ? `${testDomain.trim()} is allowed.` : `${testDomain.trim()} is blocked because it is not on the list.`;
                    } else if (c.id === "subscription") {
                      detail = c.status === "pass" ? "The pixel listens for this event."
                        : testResult.subscribedEvents.length ? `The pixel listens for ${testResult.subscribedEvents.map(sampleLabel).join(", ")} instead.`
                        : "No event subscription was found in the pixel code.";
                    }
                    return (
                      <li key={c.id} className="flex items-start gap-2">
                        {c.status === "pass" ? (
                          <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-fg" aria-hidden />
                        ) : c.status === "warn" ? (
                          <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-muted" aria-hidden />
                        ) : (
                          <XCircle className="mt-0.5 size-3.5 shrink-0 text-danger" aria-hidden />
                        )}
                        <div>
                          <span className="font-medium text-fg">{label}: </span>
                          <span className="text-muted">{detail}</span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </SidePanel>}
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
