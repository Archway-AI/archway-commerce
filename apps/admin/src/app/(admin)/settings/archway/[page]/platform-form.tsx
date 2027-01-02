"use client";

// An Archway Commerce settings page's cards, from the engine's registry (src/shop/settings-registry.ts). Plain settings save together through
// the shared save bar. For secrets, show whether a value exists and allow replacement without reading the value back.
import { useState, type FormEvent } from "react";
import { SaveBar } from "../../../../../components/save-bar.tsx";
import { Field, SaveNotice, SelectInput, TextInput, saveSettings, useSettingsForm, type SaveOutcome } from "../../../../../components/settings-kit.tsx";
import { NoticeBanner, Pill, SectionCard, primaryButton, secondaryButton } from "../../../../../components/settings-screen.tsx";
import { saveSeparateCredential, type SeparateCredentialSave } from "../../../../../components/save-bound-credential.ts";
import { useSettingsWrite } from "../../../../../components/use-settings-write.ts";
import {
  filterPaymentProviderOptions,
  filterPaymentProviderSections,
  isExperimentalAdaptersEnabled,
  settingsPatchBody,
  visibleSections,
} from "../../../../../lib/platform-settings.ts";
import type { SettingsPageView, SettingsSection } from "../../../../../lib/settings-types.ts";
import { validatePaymentConfiguration } from "../../payments/capabilities.ts";
import { CompatibilityIssueList } from "../../payments/capabilities.tsx";

type Field = SettingsSection["fields"][number];
const idOf = (name: string) => `setting-${name.replace(".", "-")}`;

/** A stored value the engine ignores, beside its field. It reads as unset until the merchant saves a good one. */
function NotInUse({ reason }: { reason: string | undefined }) {
  if (!reason) return null;
  return <p role="status" className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted"><Pill tone="warning">{`Not in use: ${reason}`}</Pill>The engine ignores the stored value. Save a valid one to use it.</p>;
}

export function PlatformForm({ view }: { view: SettingsPageView }) {
  const opened = Object.fromEntries(Object.entries(view.settings).map(([name, value]) => [
    name, name === "email.provider" ? (value || "log").trim().toLowerCase() : value ?? "",
  ]));
  const [replacement, setReplacement] = useState<{ key: string; name: string; value: string; destination: unknown } | null>(null);
  const [separate, setSeparate] = useState<SeparateCredentialSave | null>(null);
  const [credentialApproval, setCredentialApproval] = useState<SaveOutcome | null>(null);
  const [compatibilityAck, setCompatibilityAck] = useState(false);
  const isPaymentProvider = view.id === "payment-provider";
  const form = useSettingsForm<Record<string, string>>(opened, async (current, changed) => {
    if (isPaymentProvider) {
      const check = validatePaymentConfiguration({
        primaryProvider: current["payments.primary"],
        enabledProviders: current["payments.wallet"] === "braintree" ? ["braintree"] : [],
        taxMode: current["tax.provider"],
      });
      if (check.hasBlockingConflicts) {
        return {
          kind: "error",
          message: check.issues.find((i) => i.severity === "block")?.message ?? "Incompatible payment and tax combination.",
          fields: {},
        };
      }
      if (check.requiresAcknowledgment && !compatibilityAck) {
        return {
          kind: "error",
          message: "Acknowledge the provider limitations before saving.",
          fields: {},
        };
      }
    }
    if (!replacement?.value.trim()) return saveSettings("/settings", "PATCH", settingsPatchBody(current, changed));
    const { name, destination, value } = replacement;
    const fields = view.destinationFields[name]!;
    const moving = changed.some(key => fields.includes(key));
    const body = { name, value: value.trim(), destination, ...(moving ? { destinationSettings: settingsPatchBody(current, fields) } : {}) };
    const credential = separate ? null : await saveSettings("/settings/secrets", "POST", body, replacement.key);
    if (!credential || (credential.kind === "error" && credential.code === "separate_approvals")) {
      const request = separate ?? { key: replacement.key, settings: settingsPatchBody(current, [...new Set([...changed, ...fields])]),
        expected: Object.fromEntries(fields.map(field => [field, current[field]?.trim() || null])) };
      setSeparate(request);
      const { outcome, submitted } = await saveSeparateCredential(view.id, name, value.trim(), request);
      if (submitted) { setReplacement(null); setSeparate(null); }
      else if (outcome.kind === "approval") setSeparate({ ...request, approvalId: outcome.requestId });
      return outcome;
    }
    if (credential.kind !== "saved" && credential.kind !== "approval") return credential;
    setReplacement(null);
    const remaining = changed.filter(key => !fields.includes(key));
    if (!remaining.length) return credential;
    // Unrelated fields retain their own governed settings action. A retry submits only the part still outstanding.
    setCredentialApproval(credential.kind === "approval" ? credential : null);
    const result = await saveSettings("/settings", "PATCH", settingsPatchBody(current, remaining));
    if (result.kind === "error") return { ...result, applied: changed.filter(key => fields.includes(key)) };
    return result;
  });
  const experimentalEnabled = isExperimentalAdaptersEnabled(view.status);
  const visible = visibleSections(view.sections, form.values);
  const sections = isPaymentProvider
    ? filterPaymentProviderSections(visible, form.values, experimentalEnabled)
    : visible;
  const paymentValidation = isPaymentProvider
    ? validatePaymentConfiguration({
        primaryProvider: form.values["payments.primary"],
        enabledProviders: form.values["payments.wallet"] === "braintree" ? ["braintree"] : [],
        taxMode: form.values["tax.provider"],
      })
    : null;
  const routingFieldsDirty = form.changed.some((field) =>
    field === "payments.primary" || field === "payments.wallet" || field === "tax.provider",
  );
  const needsAck = Boolean(paymentValidation?.requiresAcknowledgment && routingFieldsDirty);
  const saveBlocked = Boolean(
    paymentValidation?.hasBlockingConflicts || (needsAck && !compatibilityAck),
  );

  return (
    <div className="space-y-3">
      <SaveBar
        dirty={form.dirty || !!replacement?.value.trim()}
        saving={form.busy}
        saveDisabled={saveBlocked}
        onSave={form.submit}
        onDiscard={() => { form.discard(); setReplacement(null); setSeparate(null); setCompatibilityAck(false); }}
        action="cm.shop.settings_update"
      />
      <SaveNotice outcome={credentialApproval} onReload={form.reload} />
      <SaveNotice outcome={form.outcome} onReload={form.reload} />
      {paymentValidation && paymentValidation.issues.length > 0 && (
        <div className="space-y-2" data-testid="payment-provider-compatibility-alerts">
          <CompatibilityIssueList issues={paymentValidation.issues} testId="payment-provider-conflicts" />
          {needsAck && (
            <label className="flex items-start gap-2 rounded-[var(--radius-md)] border border-line bg-surface px-3 py-2 text-xs text-fg">
              <input
                type="checkbox"
                checked={compatibilityAck}
                data-testid="payment-provider-compatibility-ack"
                onChange={(e) => setCompatibilityAck(e.target.checked)}
                className="mt-0.5 size-4"
              />
              <span>I understand these checkout limitations and want to save this provider configuration.</span>
            </label>
          )}
        </div>
      )}
      {separate && <p role="status" className="text-sm text-muted">The replacement is held on this page. After the destination is saved and approved, choose Save to finish.</p>}
      {sections.map((section) => (
        <SectionCard key={section.title} title={section.title} description={section.description}>
          <fieldset disabled={form.busy || !!separate} className="grid gap-4 sm:grid-cols-2">
            {section.fields.map((field) => field.input === "secret"
              ? <SecretField key={field.name} field={field} isSet={view.secrets[field.name] ?? false} notInUse={view.ignored?.[field.name]} draft={view.destinationFields[field.name] ? {
                value: replacement?.name === field.name ? replacement.value : null,
                set: value => setReplacement(previous => value === null ? null : { key: crypto.randomUUID(), name: field.name, value,
                  destination: previous?.name === field.name ? previous.destination : view.destinations[field.name] }),
              } : undefined} />
              : <SettingField key={field.name} field={field} value={form.values[field.name] ?? ""} error={form.fieldErrors[field.name]} notInUse={view.ignored?.[field.name]} isPaymentProvider={isPaymentProvider} experimentalEnabled={experimentalEnabled} onChange={(v) => {
                  form.set(field.name, v);
                  setCompatibilityAck(false);
                  setReplacement(draft => draft ? { ...draft, key: crypto.randomUUID() } : null);
                }} />)}
          </fieldset>
        </SectionCard>
      ))}
    </div>
  );
}

function SettingField({
  field,
  value,
  error,
  notInUse,
  isPaymentProvider,
  experimentalEnabled,
  onChange,
}: {
  field: Field;
  value: string;
  error: string | undefined;
  notInUse: string | undefined;
  isPaymentProvider: boolean;
  experimentalEnabled: boolean;
  onChange: (v: string) => void;
}) {
  const id = idOf(field.name);
  if (typeof field.input === "string") {
    const maskKey = field.name === "stripe.publishableKey" && !value.startsWith("pk_");
    return (
      <Field id={id} label={field.label} help={field.help} error={error}>
        <TextInput id={id} type={maskKey ? "password" : field.input === "url" ? "url" : "text"} value={value} onChange={onChange} error={error} />
        <NotInUse reason={notInUse} />
      </Field>
    );
  }
  let options = isPaymentProvider
    ? filterPaymentProviderOptions(field.name, field.input, value, experimentalEnabled)
    : field.input;
  if (field.name !== "email.provider") options = [{ value: "", label: "Not set" }, ...options];
  else if (!options.some(option => option.value === value)) options = [{ value, label: "Unsupported email service" }, ...options];
  return (
    <Field id={id} label={field.label} help={field.help} error={error}>
      <SelectInput id={id} value={value} onChange={onChange} options={options} />
      <NotInUse reason={notInUse} />
    </Field>
  );
}

function SecretField({ field, isSet, notInUse, draft }: { field: Field; isSet: boolean; notInUse: string | undefined; draft: { value: string | null; set: (value: string | null) => void } | undefined }) {
  const write = useSettingsWrite();
  const [localValue, setLocalValue] = useState<string | null>(null);
  const value = draft ? draft.value : localValue;
  const setValue = draft?.set ?? setLocalValue;
  const id = idOf(field.name);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!value?.trim()) return;
    const result = await write.run("/settings/secrets", { body: { name: field.name, value: value.trim() } }, "Saved. It is stored encrypted and is not shown again.");
    if (result.kind === "ok" || result.kind === "pending") setValue(null);
  }

  const editor = value !== null && <>
    <label htmlFor={id} className="sr-only">{field.label}</label>
    <TextInput id={id} type="password" value={value} onChange={setValue} />
    <div className="flex gap-2">
      {!draft && <button type="submit" disabled={write.busy || !value.trim()} className={primaryButton}>{write.busy ? "Saving…" : "Save"}</button>}
      <button type="button" onClick={() => setValue(null)} className={secondaryButton}>Cancel</button>
    </div>
  </>;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-fg">{field.label}</span>
        <Pill tone={isSet ? "success" : "neutral"}>{isSet ? "Set" : "Not set"}</Pill>
      </div>
      <NotInUse reason={notInUse} />
      <NoticeBanner notice={write.notice} />
      {value === null ? (
        <button type="button" onClick={() => setValue("")} className={secondaryButton} aria-label={`${isSet ? "Replace" : "Add"} ${field.label.toLowerCase()}`}>
          {isSet ? "Replace" : "Add"}
        </button>
      ) : draft ? <div className="space-y-2">{editor}</div> : <form onSubmit={save} className="space-y-2" noValidate>{editor}</form>}
      {field.help && <p className="text-xs text-muted">{field.help}</p>}
    </div>
  );
}
