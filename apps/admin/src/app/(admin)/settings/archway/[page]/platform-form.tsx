"use client";

// An Archway Commerce settings page's cards, from the engine's registry (src/shop/settings-registry.ts). Plain settings save together through
// the shared save bar. For secrets, show whether a value exists and allow replacement without reading the value back.
import { agentAmount, agentLimit } from "./agent-amount.ts";
import { UcpPlatforms, type UcpPlatform } from "./ucp-platforms.tsx";
import { StripeDisconnect } from "../../payments/stripe-connect.tsx";
import type { StripeConnectSummary } from "../../../../../lib/engine-types.ts";
import { eventDestinations, emailConnection, payoutOptions } from "./connection-sections.ts";
import { useState, type FormEvent } from "react";
import Link from "next/link";
import { Disclosure, SidePanel } from "@archwayai/ui/ui";
import { ConfirmDialog } from "../../../../../components/ui/dialog.tsx";
import { LeaveGuard, SaveBar } from "../../../../../components/save-bar.tsx";
import { CheckboxRow, Field, SaveNotice, SelectInput, TextInput, saveSettings, useSettingsForm, type SaveOutcome } from "../../../../../components/settings-kit.tsx";
import { NoticeBanner, Pill, SectionCard, primaryButton, secondaryButton } from "../../../../../components/settings-screen.tsx";
import { saveSeparateCredential, type SeparateCredentialSave } from "../../../../../components/save-bound-credential.ts";
import { useSettingsWrite } from "../../../../../components/use-settings-write.ts";
import { settingsPatchBody, visibleSections } from "../../../../../lib/platform-settings.ts";
import type { SettingsPageView, SettingsSection } from "../../../../../lib/settings-types.ts";

type Field = SettingsSection["fields"][number];
const idOf = (name: string) => `setting-${name.replace(".", "-")}`;

/** A stored value the engine ignores, beside its field. It reads as unset until the merchant saves a good one. */
function NotInUse({ reason }: { reason: string | undefined }) {
  if (!reason) return null;
  return <p role="status" className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted"><Pill tone="warning">{`Not in use: ${reason}`}</Pill>The engine ignores the stored value. Save a valid one to use it.</p>;
}

export function PlatformForm({ view, panel = false, status, mediaTest, stripe = false, connect, currency, platforms }: {
  mediaTest?: React.ReactNode; currency?: string; platforms?: UcpPlatform[] | null; stripe?: boolean; connect?: StripeConnectSummary | null | undefined; status?: React.ReactNode; view: SettingsPageView; panel?: boolean }) {
  const [access, showAccess] = useState(false);
  const outside = panel && view.id === "api-access";
  const events = panel && view.id === "server-events";
  const [editing, setEditing] = useState<string[]>([]);
  const agent = panel && view.id === "agentic" && currency;
  const [expanded, setExpanded] = useState(panel);
  const [confirmClose, setConfirmClose] = useState(false);
  const [edits, setEdits] = useState<Record<string, boolean>>({});
  const [writing, setWriting] = useState(false);
  const opened = Object.fromEntries(Object.entries(view.settings).map(([name, value]) => [
    name, agent && name === "agentic.maxOrderMinor" ? agentAmount(value ?? "", agent) : name === "email.provider" ? (value || "log").trim().toLowerCase() : value ?? "",
  ]));
  const [replacement, setReplacement] = useState<{ key: string; name: string; value: string; destination: unknown } | null>(null);
  const [separate, setSeparate] = useState<SeparateCredentialSave | null>(null);
  const [credentialApproval, setCredentialApproval] = useState<SaveOutcome | null>(null);
  const form = useSettingsForm<Record<string, string>>(opened, async (current, changed) => {
    if (agent && changed.includes("agentic.maxOrderMinor")) {
      const amount = agentLimit(current["agentic.maxOrderMinor"] ?? "", agent);
      if (amount === null) {
        const message = `Enter a positive amount in ${agent} with the correct number of decimal places.`;
        return { kind: "error", message, fields: { "agentic.maxOrderMinor": message } };
      }
      return saveSettings("/settings", "PATCH", settingsPatchBody({ ...current, "agentic.maxOrderMinor": amount }, changed));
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
  }, { hasReplacement: !!replacement?.value.trim() });
  const sections = visibleSections(view.sections, form.values);

  const [confirmRemoval, setConfirmRemoval] = useState(false);
  function save() {
    if (form.base["agentic.maxOrderMinor"]?.trim() && !form.values["agentic.maxOrderMinor"]?.trim()) {
      setConfirmRemoval(true);
      return;
    }
    void form.submit();
  }
  const removal = <ConfirmDialog open={confirmRemoval} onOpenChange={setConfirmRemoval} title="Remove the agent order limit?"
    description="Shopping agents will have no maximum order total under this setting. Other changes in this form will also be submitted."
    danger confirmLabel="Remove limit and save" onConfirm={() => {
      setConfirmRemoval(false);
      void form.submit();
    }} />;
  const dirty = form.dirty || !!replacement?.value.trim();
  const independentEdit = Object.values(edits).some(Boolean);
  const busy = form.busy || writing;
  function discard() {
    form.discard();
    setReplacement(null);
    setSeparate(null);
  }
  function close() {
    if (busy) return;
    if (dirty || independentEdit) setConfirmClose(true);
    else setExpanded(false);
  }
  const notices = (
    <>
      <SaveNotice outcome={credentialApproval} onReload={form.reload} />
      <SaveNotice outcome={form.outcome} onReload={form.reload} />
      {separate && <p role="status" className="text-sm text-muted">The replacement is held on this page. After the destination is saved and approved, choose Save to finish.</p>}
    </>
  );
  const mediaPanel = panel && view.id === "media";
  const panelTitles: Record<string, string> = {
    "api-access": "Outside tools", agentic: "Shopping agent checkout", media: "Storage and search", hosting: "Storefront addresses", email: "Email and text delivery",
  };
  const labels: Record<string, string> = {
    "urls.storefrontUrl": "Online store address", "urls.checkoutUrl": "Checkout address",
    "urls.cartUrl": "Cart address", "urls.publicUrl": "Engine public address",
    "email.provider": "Email provider", "email.smtpHost": "Server", "email.smtpUser": "Username", "email.smtpSecurity": "Use a secure connection",
    "stripe.settlementCurrency": "Payout currency", "stripe.secretKey": "Connection key",
  };
  const renderFields = (fields: readonly Field[]) => (
    <fieldset aria-invalid={fields.some(field => form.fieldErrors[field.name] || view.ignored?.[field.name]) || undefined} disabled={form.busy || !!separate} className={panel ? "grid gap-4" : "grid gap-4 sm:grid-cols-2"}>
      {fields.map(field => panel && labels[field.name] ? { ...field, label: labels[field.name]! } : field).map((field) => field.input === "secret"
        ? <SecretField action={field.name === "stripe.secretKey" && connect && <StripeDisconnect summary={connect} onBusy={setWriting} disabled={busy || dirty || independentEdit} label="Disconnect" />}
            key={field.name} field={field} inline={panel && (field.name === "email.smtpPassword" || field.name === "stripe.secretKey")} trackEdit={dirty => setEdits(previous => ({ ...previous, [field.name]: dirty }))} trackWrite={setWriting} isSet={view.secrets[field.name] ?? false} notInUse={view.ignored?.[field.name]} draft={view.destinationFields[field.name] ? {
          value: replacement?.name === field.name ? replacement.value : null,
          set: value => setReplacement(previous => value === null ? null : { key: crypto.randomUUID(), name: field.name, value,
            destination: previous?.name === field.name ? previous.destination : view.destinations[field.name] }),
        } : undefined} />
        : <SettingField key={field.name} panel={panel} field={field} value={form.values[field.name] ?? ""} error={form.fieldErrors[field.name]} notInUse={view.ignored?.[field.name]} onChange={(v) => {
            form.set(field.name, v);
            setReplacement(draft => draft ? { ...draft, key: crypto.randomUUID() } : null);
          }} />)}
    </fieldset>
  );
  const allFields = sections.flatMap(section => section.fields);
  const storefront = ["urls.storefrontUrl", "urls.checkoutUrl", "urls.cartUrl"];
  const mail = panel && view.id === "email" ? emailConnection(allFields) : null;
  const fields = (
    <div className="space-y-4">
      {notices}
      {events ? <>
        {eventDestinations(sections).map(section => {
          const key = section.fields.find(f => f.input === "secret");
          const name = section.title.replace(" API", "");
          const invalid = section.fields.some(field => form.fieldErrors[field.name] || view.ignored?.[field.name]);
          const open = invalid || editing.includes(section.title);
          const action = !key ? "Settings" : view.secrets[key.name] ? "Manage key" : "Add key";
          const destination = (view.status as { destinations?: { name: string; status: string; sent7d: number; failed7d: number }[] })?.destinations?.find(d => d.name.replace(" API", "") === name);
          return <section className="space-y-2" key={section.title}>
            <div className="flex items-center justify-between gap-2 text-sm">
              {name}
              <button type="button" aria-expanded={open} disabled={invalid} className={secondaryButton} onClick={() => setEditing(open ? editing.filter(t => t !== section.title) : [...editing, section.title])}>
                {open ? "Close" : action}
              </button>
            </div>
            {destination?.status === "connected" && <p className="text-xs text-muted">Connected · Last 7 days · {destination.sent7d} sent, {destination.failed7d} failed.</p>}
            <div hidden={!open}>{renderFields(section.fields)}</div>
          </section>;
        })}
        <p className="text-[13px] text-muted">Send purchase events to your connected services.</p>
        <p className="text-xs text-muted">Paid orders, refunds and fulfillments come from store records. They do not read browser consent.</p>
      </> : outside ? <>
        <CheckboxRow id="status-links" label="Include order status links in event messages" checked={form.values["webhooks.includeOrderStatusUrl"] === "true"}
          onChange={checked => form.set("webhooks.includeOrderStatusUrl", String(checked))} />
        <p className="text-[13px] text-muted">Anyone with a link can view the order and start an eligible return.</p>
        <NotInUse reason={view.ignored?.["webhooks.includeOrderStatusUrl"]} />
        <h2 className="text-sm font-medium">For developers</h2>
        <div className="space-y-3">
          <h3 className="text-[13px] font-medium">Signing keys</h3>
          <p className="text-[13px] text-muted">Replacing signing keys changes webhook signatures or signs customers out and invalidates order status links.</p>
          {status}
          {renderFields(allFields.filter(f => f.name !== "webhooks.includeOrderStatusUrl"))}
        </div>
      </> : agent ? <>
        <CheckboxRow id="agent-enabled" label="Allow shopping agents to check out" checked={form.values["agentic.acpEnabled"] !== "false"}
          onChange={checked => form.set("agentic.acpEnabled", String(checked))} />
        <p className="text-xs text-muted">Turning this off stops agent checkout. Discovery stays public.</p>
        <NotInUse reason={view.ignored?.["agentic.acpEnabled"]} />
        <Field id="agent-limit" label="Maximum order total" help="Leave empty for no cap." error={form.fieldErrors["agentic.maxOrderMinor"]}>
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-sm text-muted">{agent}</span>
            <TextInput id="agent-limit" value={form.values["agentic.maxOrderMinor"] ?? ""} onChange={v => form.set("agentic.maxOrderMinor", v)} error={form.fieldErrors["agentic.maxOrderMinor"]} />
          </div>
          <NotInUse reason={view.ignored?.["agentic.maxOrderMinor"]} />
        </Field>
        {platforms ? <button type="button" className="text-sm underline" onClick={() => showAccess(true)}>Shopping agent access</button>
          : <p role="alert" className="text-sm text-warning">Shopping agent access could not be loaded.</p>}
        {status}
      </> : panel && view.id === "hosting" ? <>
        {renderFields(storefront.flatMap(name => allFields.filter(field => field.name === name)))}
        <h3 className="text-sm font-medium">For developers</h3>
        {renderFields(allFields.filter(field => !storefront.includes(field.name)))}
      </> : stripe ? <>
        <div className="space-y-1.5 text-[13px] font-medium">Account
          <div className="rounded-[var(--radius-sm)] border border-line-strong px-3 py-2 text-sm font-normal">Not known</div>
        </div>
        {renderFields(allFields.filter(f => f.name === "stripe.settlementCurrency"))}
        <h3 className="text-sm font-medium">For developers</h3>
        <div className="space-y-4 [&_label]:text-sm [&_label]:font-normal">
          {renderFields(allFields.filter(f => f.name !== "stripe.settlementCurrency"))}
          <p className="text-[13px] text-muted">Keys are stored encrypted and never shown again.</p>
        </div>
        <p className="flex items-center gap-2 text-[13px] text-muted">
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
          A key change may need owner approval.
        </p>
      </> : mail ? <>
        {renderFields(mail.main)}
        {mail.credentials.length > 0 && <>
          <h3 className="text-sm font-medium">For developers</h3>
          {renderFields(mail.credentials)}
        </>}
        {status}
        <Disclosure summary="More" openOnError>{renderFields(mail.extra)}</Disclosure>
      </> : sections.map((section) => {
        const s3 = mediaPanel && section.fields.some(field => field.name === "media.s3Bucket");
        const main = ["media.s3Bucket", "media.s3Region", "media.s3AccessKeyId"];
        const controls = s3 ? (
          <>
            {renderFields(main.slice(0, 2).flatMap(name => section.fields.filter(field => field.name === name)))}
            <h3 className="text-sm font-medium">For developers</h3>
            {renderFields(section.fields.filter(field => field.name === "media.s3AccessKeyId").map(field => ({ ...field, label: "Access key" })))}
            {renderFields(section.fields.filter(field => !main.includes(field.name)))}
          </>
        ) : renderFields(section.fields.map(field => {
          if (!mediaPanel || field.name !== "media.storage" || typeof field.input === "string") return field;
          return { ...field, label: "Provider", input: field.input.map(option =>
            option.value === "s3" ? { ...option, label: "S3-compatible storage" } : option) };
        }));
        if (mediaPanel && section.fields.some(field => field.name === "media.transform")) {
          return <Disclosure key={section.title} openOnError summary="Image delivery">{controls}</Disclosure>;
        }
        return panel ? (
          <section key={section.title} className="space-y-2">
            {!(mediaPanel && (s3 || section.title === "Storage")) && <h3 className="text-sm font-semibold">{section.title}</h3>}
            {section.description && !(mediaPanel && section.title === "Storage") && <p className="text-xs text-muted">{section.description}</p>}
            {controls}
          </section>
        ) : (
          <SectionCard key={section.title} title={section.title} description={section.description}>{controls}</SectionCard>
        );
      })}
      {panel && view.id === "media" && (
        <div className="space-y-3 border-t border-line pt-4 text-sm">
          {mediaTest}
          <div className="flex items-center justify-between">Search and discovery<Link className={secondaryButton} href="/settings/search">Manage</Link></div>
          <div className="flex items-center justify-between">Backups<Link className={secondaryButton} href="/settings/archway/data">View backups</Link></div>
          <p className="text-xs text-muted">Backup download links last 15 minutes.</p>
        </div>
      )}
    </div>
  );
  if (access && platforms) return <UcpPlatforms platforms={platforms} onClose={() => showAccess(false)} />;
  if (!panel) return (
    <>
      <SaveBar dirty={dirty} saving={form.busy} onSave={save} onDiscard={discard} action="cm.shop.settings_update" />
      {fields}
      {removal}
    </>
  );
  if (!expanded) return (
    <SectionCard title={view.title}>
      {notices}
      <button type="button" className={secondaryButton} onClick={() => setExpanded(true)}>Edit connection</button>
    </SectionCard>
  );
  return (
    <>
      <LeaveGuard dirty={dirty || independentEdit} />
      <SidePanel title={panelTitles[view.id] ?? view.title} recordKey={view.id} onClose={close} footer={
        <div className="flex w-full flex-wrap justify-end gap-2">
          <button type="button" className={secondaryButton} disabled={busy} onClick={close}>{view.id === "server-events" && !dirty && !independentEdit ? "Done" : "Cancel"}</button>
          {(view.id !== "server-events" || dirty) && <button type="button" className={mediaPanel && (busy || !dirty) ? `${secondaryButton} disabled:text-muted disabled:opacity-100!` : primaryButton} disabled={busy || !dirty} onClick={save} data-archway-action="cm.shop.settings_update">
            {form.busy ? "Saving…" : view.id === "hosting" || agent || outside ? "Save" : "Save connection"}
          </button>}
        </div>
      }><div className={mediaPanel ? "space-y-4 [&_label]:text-sm [&_label]:font-normal" : "space-y-4"}>{!mail && !agent && !events && !outside && status}{fields}</div></SidePanel>
      {removal}
      <ConfirmDialog open={confirmClose} onOpenChange={setConfirmClose} title="Discard connection changes?"
        description="This clears unsaved settings and any replacement credentials. Submitted requests stay in effect."
        danger confirmLabel="Discard changes" onConfirm={() => {
          discard();
          setEdits({});
          setConfirmClose(false);
          setExpanded(false);
        }} />
    </>
  );
}

const regions = [
  { value: "", label: "Not set" }, { value: "auto", label: "Automatic" },
  { value: "eu-west-2", label: "United Kingdom" }, { value: "eu-west-1", label: "Ireland" },
  { value: "us-east-1", label: "US East (Virginia)" }, { value: "us-west-2", label: "US West (Oregon)" },
  { value: "ca-central-1", label: "Canada (Central)" }, { value: "custom", label: "Other region" },
];

function StorageRegion({ id, value, onChange }: { id: string; value: string; onChange: (value: string) => void }) {
  const [custom, setCustom] = useState(false);
  const other = custom || !regions.some(region => region.value !== "custom" && region.value === value);
  return <>
    <SelectInput id={id} value={other ? "custom" : value} options={regions} onChange={next => {
      setCustom(next === "custom");
      if (next !== "custom") onChange(next);
    }} />
    {other && <div className="mt-4"><Field id={id + "-code"} label="Region code">
      <TextInput id={id + "-code"} value={value} onChange={onChange} />
    </Field></div>}
  </>;
}

function SettingField({ field, value, error, notInUse, onChange, panel }: { panel: boolean; field: Field; value: string; error: string | undefined; notInUse: string | undefined; onChange: (v: string) => void }) {
  const id = idOf(field.name);
  if (field.name === "media.s3Region") return (
    <Field id={id} label={field.label} help={field.help} error={error}>
      <StorageRegion id={id} value={value} onChange={onChange} />
    </Field>
  );
  if (panel && field.name === "stripe.settlementCurrency") return (
    <Field id={id} label={field.label} error={error}>
      <SelectInput id={id} options={payoutOptions(value)} value={value} onChange={onChange} />
      <NotInUse reason={notInUse} />
    </Field>
  );
  if (typeof field.input === "string") {
    const maskKey = field.name === "stripe.publishableKey" && !value.startsWith("pk_");
    return (
      <Field id={id} label={field.label} help={field.help} error={error}>
        <TextInput id={id} type={maskKey ? "password" : field.input === "url" ? "url" : "text"} value={value} onChange={onChange} error={error} />
        <NotInUse reason={notInUse} />
      </Field>
    );
  }
  let options = field.input;
  if (panel && field.name === "email.provider") options = options.map(o => o.value === "smtp" ? { ...o, label: "SMTP" } : o);
  if (field.name !== "email.provider") options = [{ value: "", label: "Not set" }, ...options];
  else if (!options.some(option => option.value === value)) options = [{ value, label: "Unsupported email service" }, ...options];
  return (
    <Field id={id} label={field.label} help={field.help} error={error}>
      <SelectInput id={id} value={value} onChange={onChange} options={options} />
      <NotInUse reason={notInUse} />
    </Field>
  );
}

function SecretField({ action, inline, field, isSet, notInUse, draft, trackEdit, trackWrite }: { action?: React.ReactNode; inline: boolean; trackEdit: (dirty: boolean) => void; trackWrite: (busy: boolean) => void; field: Field; isSet: boolean; notInUse: string | undefined; draft: { value: string | null; set: (value: string | null) => void } | undefined }) {
  const write = useSettingsWrite();
  const [localValue, setLocalValue] = useState<string | null>(null);
  const value = draft ? draft.value : localValue;
  function setValue(next: string | null) {
    if (draft) draft.set(next);
    else {
      setLocalValue(next);
      trackEdit(!!next);
    }
  }
  const id = idOf(field.name);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!value?.trim()) return;
    trackWrite(true);
    const result = await write.run("/settings/secrets", { body: { name: field.name, value: value.trim() } }, "Saved. It is stored encrypted and is not shown again.");
    trackWrite(false);
    if (result.kind === "ok" || result.kind === "pending") setValue(null);
  }

  const editor = (inline || value !== null) && <>
    <label htmlFor={id} className="sr-only">{field.label}</label>
    <TextInput id={id} type="password" value={value ?? ""} onChange={setValue} />
    <div className="flex flex-wrap gap-2">
      {!draft && <button type="submit" disabled={write.busy || !value?.trim()} className={inline ? secondaryButton : primaryButton}>{write.busy ? "Saving…" : inline ? isSet ? "Replace key" : "Add key" : "Save"}</button>}
      {action}
      {(!inline || value) && <button type="button" onClick={() => setValue(null)} className={secondaryButton}>Cancel</button>}
    </div>
  </>;
  return (
    <div className="space-y-1.5" aria-invalid={write.notice?.kind === "error" || undefined}>
      <div className="flex items-center justify-between gap-2">
        <span className={field.name === "media.s3SecretAccessKey" || field.name === "stripe.secretKey" ? "text-sm font-normal text-fg" : "text-[13px] font-medium text-fg"}>{field.label}</span>
        <Pill tone={isSet ? "success" : "neutral"}>{isSet ? "Set" : "Not set"}</Pill>
      </div>
      <NotInUse reason={notInUse} />
      <NoticeBanner notice={write.notice} />
      {field.name === "customer.secret" && <p className="text-sm text-danger">Replacing this key signs customers out and invalidates existing order status links.</p>}
      {field.name === "webhooks.signingKey" && <p className="text-sm text-danger">Replacing this key changes webhook signatures. Update every receiving service.</p>}
      {inline && draft ? <>
        <label htmlFor={id} className="sr-only">{field.label}</label>
        <TextInput id={id} type="password" value={value ?? ""} onChange={text => setValue(text || null)} />
        {value && <button type="button" onClick={() => setValue(null)} className={secondaryButton}>Clear</button>}
      </> : !inline && value === null ? (
        <button type="button" onClick={() => setValue("")} className={secondaryButton} aria-label={`${isSet ? "Replace" : "Add"} ${field.label.toLowerCase()}`}>
          {isSet ? "Replace" : "Add"}
        </button>
      ) : draft ? <div className="space-y-2">{editor}</div> : <form onSubmit={save} className="space-y-2" noValidate>{editor}</form>}
      {field.help && <p className="text-xs text-muted">{field.help}</p>}
    </div>
  );
}
