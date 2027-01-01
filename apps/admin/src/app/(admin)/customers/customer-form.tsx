"use client";

// The customer form groups overview, marketing, and address on the left and tax, notes and tags on the right.
// A bar with Discard and Save shows only while the form has unsaved changes. The engine's field errors appear under the field they name.

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Card } from "../../../components/ui.tsx";
import { GovernedFeedback, type ActionFeedback } from "../../../components/governed-notice.tsx";
import {
  PHONE_HINT,
  addTags,
  buildCreateBody,
  buildUpdateBody,
  emptyCustomerForm,
  formFromCustomer,
  isFormDirty,
  localeOptions,
  mapApiErrors,
  normalizePhone,
  samePhone,
  validateCustomerForm,
  type AddressFormValues,
  type CustomerFormValues,
  type CustomerRecord,
} from "../../../lib/customer-form-helpers.ts";
import {
  AddressFields,
  CheckboxField,
  ErrorList,
  SelectField,
  SwitchField,
  TextAreaField,
  TextField,
  adminWrite,
  btnPrimary,
  btnSecondary,
  useCountries,
} from "./customer-ui.tsx";

export type CustomerFormProps = { mode: "create" } | { mode: "edit"; customer: CustomerRecord };

const FIELD_KEYS = [
  "email",
  "firstName",
  "lastName",
  "phone",
  "locale",
  "note",
  "tags",
  "emailMarketing",
  "smsMarketing",
  "collectTax",
  ...(["countryCode", "firstName", "lastName", "company", "address1", "address2", "city", "provinceCode", "zip", "phone"] as const).map((k) => `address.${k}`),
];

const OPT_IN_OPTIONS = [
  { value: "SINGLE_OPT_IN", label: "Single opt-in" },
  { value: "CONFIRMED_OPT_IN", label: "Confirmed opt-in" },
  { value: "UNKNOWN", label: "Unknown" },
];

export function CustomerForm(props: CustomerFormProps) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [initial] = useState<CustomerFormValues>(() => (props.mode === "edit" ? formFromCustomer(props.customer) : emptyCustomerForm()));
  const [values, setValues] = useState<CustomerFormValues>(initial);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [general, setGeneral] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [conflict, setConflict] = useState(false);
  const [saving, setSaving] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [tagDraft, setTagDraft] = useState("");
  const [tagError, setTagError] = useState<string | null>(null);
  const { countries, loaded } = useCountries();

  const dirty = isFormDirty(values, initial);
  const create = props.mode === "create";
  const phoneOk = normalizePhone(values.phone) !== null;
  const smsHint =
    initial.smsMarketing && !samePhone(values.phone, initial.phone)
      ? "Changing the phone number ends SMS consent. Tick this box again once the customer agrees to texts on the new number."
      : phoneOk || values.smsMarketing
        ? undefined
        : "Add a phone number in international format to turn this on.";

  // A browser refresh or tab close with unsaved changes asks first.
  useEffect(() => {
    if (!dirty || leaving) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, leaving]);

  function update(change: Partial<CustomerFormValues>) {
    let patch = change;
    // The engine ends SMS consent when the phone number changes, so the box unticks with it and comes back if the old number is restored.
    if (change.phone !== undefined && initial.smsMarketing) {
      const was = samePhone(values.phone, initial.phone);
      const now = samePhone(change.phone, initial.phone);
      if (was && !now) patch = { ...change, smsMarketing: false };
      else if (!was && now) patch = { ...change, smsMarketing: true };
    }
    setValues((v) => ({ ...v, ...patch }));
    setErrors((prev) => {
      const next = { ...prev };
      for (const k of Object.keys(patch)) delete next[k];
      return next;
    });
  }

  function updateAddress(patch: Partial<AddressFormValues>) {
    setValues((v) => ({ ...v, address: { ...v.address, ...patch } }));
    setErrors((prev) => {
      const next = { ...prev };
      for (const k of Object.keys(patch)) delete next[`address.${k}`];
      return next;
    });
  }

  function commitTags(raw: string) {
    const r = addTags(values.tags, raw);
    setTagError(r.error);
    if (r.tags.length !== values.tags.length) update({ tags: r.tags });
  }

  function onTagChange(text: string) {
    const comma = text.lastIndexOf(",");
    if (comma === -1) {
      setTagDraft(text);
      return;
    }
    commitTags(text.slice(0, comma));
    setTagDraft(text.slice(comma + 1));
  }

  function discard() {
    setValues(initial);
    setErrors({});
    setGeneral([]);
    setFeedback(null);
    setConflict(false);
    setTagDraft("");
    setTagError(null);
  }

  function focusFirstInvalid() {
    requestAnimationFrame(() => formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus());
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    // A tag typed but not yet added is added now, so Save never loses it.
    let current = values;
    if (tagDraft.trim()) {
      const r = addTags(values.tags, tagDraft);
      current = { ...values, tags: r.tags };
      setValues(current);
      setTagDraft("");
      setTagError(r.error);
    }
    setFeedback(null);
    setGeneral([]);
    setConflict(false);

    const problems = validateCustomerForm(current, loaded ? countries : undefined, create);
    if (Object.keys(problems).length > 0) {
      setErrors(problems);
      focusFirstInvalid();
      return;
    }
    const body = props.mode === "create" ? buildCreateBody(current) : buildUpdateBody(current, initial, props.customer.version);
    if (body === null) {
      setErrors({});
      return;
    }

    setSaving(true);
    const outcome = await adminWrite(props.mode === "create" ? "/customers" : `/customers/${props.customer.id}`, props.mode === "create" ? "POST" : "PATCH", body);
    if (outcome.kind === "ok") {
      setErrors({});
      setLeaving(true);
      const id = props.mode === "edit" ? props.customer.id : outcome.data?.id;
      router.push(typeof id === "string" ? `/customers/${id}` : "/customers");
      if (props.mode === "edit") router.refresh();
      return;
    }
    setSaving(false);
    if (outcome.kind === "pending") setFeedback({ kind: "pending", ...outcome.pending });
    else if (outcome.kind === "conflict") setConflict(true);
    else {
      const mapped = mapApiErrors({ error: outcome.error, data: outcome.data }, FIELD_KEYS, { aliases: { taxExempt: "collectTax" }, addressPrefix: "address." });
      setErrors(mapped.fields);
      setGeneral(mapped.general);
      if (Object.keys(mapped.fields).length) focusFirstInvalid();
    }
  }

  const summary = Object.keys(errors).length > 0 ? ["Fix the highlighted fields and save again."] : [];

  return (
    <form ref={formRef} onSubmit={save} noValidate aria-label={create ? "Add customer" : "Edit customer"}>
      <div className="mb-4 space-y-3 empty:hidden">
        <GovernedFeedback feedback={feedback} />
        <ErrorList messages={[...summary, ...general]} />
        {conflict && (
          <div role="alert" className="banner banner-warn flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="font-medium text-fg">This customer changed since you opened it.</p>
              <p className="mt-0.5 text-[13px] text-muted">Reload to see the latest details. Your unsaved changes will be lost.</p>
            </div>
            <button type="button" className={btnSecondary} onClick={() => window.location.reload()}>
              Reload
            </button>
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <div className="min-w-0 space-y-5">
          <Card title="Customer overview">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <TextField label="First name" placeholder="First name" value={values.firstName} onChange={(v) => update({ firstName: v })} error={errors.firstName} autoComplete="off" />
              <TextField label="Last name" placeholder="Last name" value={values.lastName} onChange={(v) => update({ lastName: v })} error={errors.lastName} autoComplete="off" />
              <div className="sm:col-span-2">
                <SelectField
                  label="Language"
                  value={values.locale}
                  onChange={(v) => update({ locale: v })}
                  options={localeOptions(values.locale || (props.mode === "edit" ? props.customer.locale : null)).slice(1)}
                  placeholder="Default language"
                  error={errors.locale}
                  hint="The language of the messages this customer gets."
                />
              </div>
              <TextField label="Email" placeholder="name@example.com" type="email" value={values.email} onChange={(v) => update({ email: v })} error={errors.email} autoComplete="off" />
              <TextField
                label="Phone number"
                type="tel"
                inputMode="tel"
                value={values.phone}
                onChange={(v) => update({ phone: v })}
                error={errors.phone}
                hint={PHONE_HINT}
                placeholder="+1 555 010 0100"
                autoComplete="off"
              />
            </div>
          </Card>

          <Card title="Marketing">
            <div className="space-y-3 max-sm:space-y-1">
              <CheckboxField
                label="Customer agreed to receive marketing emails"
                checked={values.emailMarketing}
                onChange={(c) => update({ emailMarketing: c })}
                error={errors.emailMarketing}
              />
              <CheckboxField
                label="Customer agreed to receive SMS marketing texts"
                checked={values.smsMarketing}
                onChange={(c) => update({ smsMarketing: c })}
                disabled={!phoneOk && !values.smsMarketing}
                hint={smsHint}
                error={errors.smsMarketing}
              />
              {values.smsMarketing && (
                <div className="ml-6 max-w-xs">
                  <SelectField
                    label="SMS opt-in level"
                    value={values.smsOptInLevel}
                    onChange={(v) => update({ smsOptInLevel: v as CustomerFormValues["smsOptInLevel"] })}
                    options={OPT_IN_OPTIONS}
                  />
                </div>
              )}
              <p className="text-[13px] text-muted">Ask for permission before subscribing customers to marketing emails or texts.</p>
            </div>
          </Card>

          {create ? (
            <Card title="Default address" description="Leave it empty to add one later.">
              <AddressFields compact values={values.address} onChange={updateAddress} errors={errors} errorPrefix="address." countries={countries} loaded={loaded} />
            </Card>
          ) : (
            <Card title="Addresses">
              <p className="text-sm text-muted">Manage the default address under Addresses on the customer page.</p>
            </Card>
          )}
        </div>

        <div className="min-w-0 space-y-5">
          <Card title="Tax settings">
            <div className="space-y-3">
              <SwitchField
                label="Collect tax"
                error={errors.collectTax}
                checked={values.collectTax}
                onChange={(c) => update({ collectTax: c })}
                description="Turn this off for a customer who does not pay tax, such as a reseller. It applies at checkout once the customer is signed in to their account."
              />
              <p className="text-[13px] text-muted">
                Tax exemption certificates alone do not change prices.{" "}
                {create ? "You can add them after you save the customer." : "You can manage them under Marketing and tax on the customer page."}
              </p>
            </div>
          </Card>

          <Card title="Notes">
            <TextAreaField label="Notes" hideLabel rows={3} value={values.note} onChange={(v) => update({ note: v })} error={errors.note} maxLength={5000} hint="Only you and other staff can see notes." />
          </Card>

          <Card title="Tags">
            <div className="space-y-3">
              <TextField
                label="Tags"
                hideLabel
                value={tagDraft}
                onChange={onTagChange}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitTags(tagDraft);
                    setTagDraft("");
                  }
                }}
                onBlur={() => {
                  if (tagDraft.trim()) {
                    commitTags(tagDraft);
                    setTagDraft("");
                  }
                }}
                placeholder="Add a tag and press Enter"
                hint="Separate tags with commas."
                error={tagError ?? errors.tags}
                autoComplete="off"
              />
              {values.tags.length > 0 && (
                <ul className="flex flex-wrap gap-1.5" aria-label="Tags on this customer">
                  {values.tags.map((tag) => (
                    <li key={tag} className="inline-flex max-w-full items-center gap-1 rounded-[var(--radius-sm)] bg-surface-strong pl-2 text-xs text-fg">
                      <span className="min-w-0 wrap-anywhere">{tag}</span>
                      <button
                        type="button"
                        aria-label={`Remove tag ${tag}`}
                        onClick={() => update({ tags: values.tags.filter((t) => t !== tag) })}
                        className="inline-flex size-6 shrink-0 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-focus max-sm:size-11"
                      >
                        <span aria-hidden="true">×</span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Card>
        </div>
      </div>

      {(dirty || tagDraft.trim() !== "") && (
        <div
          role="region"
          aria-label="Unsaved changes"
          className="sticky bottom-4 z-30 mx-auto mt-6 flex w-full max-w-xl flex-wrap items-center justify-between gap-3 rounded-[var(--radius-lg)] border border-line-strong bg-surface px-4 py-2.5 shadow-lg"
        >
          <p className="text-sm font-medium text-fg">Unsaved changes</p>
          <div className="flex items-center gap-2">
            <button type="button" className={btnSecondary} onClick={discard} disabled={saving}>
              Discard
            </button>
            <button type="submit" className={btnPrimary} disabled={saving}>
              {saving ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      )}
    </form>
  );
}
