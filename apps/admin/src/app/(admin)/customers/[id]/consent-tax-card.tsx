"use client";

// Marketing consent (email and SMS) and tax settings of one customer, as one card.
// Only the Collect tax switch changes prices. Exemptions are records of certificates the customer holds.

import { useRouter } from "next/navigation";
import { useId, useState, useTransition } from "react";
import { Card } from "../../../../components/ui.tsx";
import { GovernedFeedback, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import { useRecordVersion } from "../../../../components/record-version.tsx";
import {
  emailConsentStatus,
  humanizeExemption,
  mapApiErrors,
  normalizePhone,
  optInLevelLabel,
  relativeDate,
  smsConsentStatus,
  type EmailConsentRecord,
  type SmsConsentRecord,
} from "../../../../lib/customer-form-helpers.ts";
import {
  Badge,
  Dialog,
  DialogActions,
  ErrorList,
  SelectField,
  SwitchField,
  TextField,
  adminWrite,
  btnPrimary,
  btnSecondary,
  useNow,
  useTaxExemptions,
  type WriteOutcome,
} from "../customer-ui.tsx";

export const EMAIL_STATES = [
  { value: "subscribed", label: "Subscribed" },
  { value: "unsubscribed", label: "Unsubscribed" },
] as const;
export type EmailConsentState = (typeof EMAIL_STATES)[number]["value"];

const SMS_STATES = [
  { value: "SUBSCRIBED", label: "Subscribed" },
  { value: "UNSUBSCRIBED", label: "Unsubscribed" },
  { value: "PENDING", label: "Waiting for confirmation" },
];
const OPT_IN_LEVELS = [
  { value: "SINGLE_OPT_IN", label: "Single opt-in" },
  { value: "CONFIRMED_OPT_IN", label: "Confirmed opt-in" },
  { value: "UNKNOWN", label: "Unknown" },
];

export function ConsentTaxCard({
  customerId,
  version: initialVersion,
  email,
  phone,
  emailConsent,
  smsConsent,
  taxExempt,
  taxExemptions,
  timeZone,
}: {
  customerId: string;
  version: number;
  email: string;
  phone: string | null;
  emailConsent: EmailConsentRecord;
  smsConsent: SmsConsentRecord | null;
  taxExempt: boolean;
  taxExemptions: string[];
  timeZone?: string | undefined;
}) {
  const router = useRouter();
  const now = useNow();
  const [version, setVersion] = useRecordVersion(initialVersion);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, refresh] = useTransition();
  const [dialog, setDialog] = useState<"email" | "sms" | null>(null);
  const [collectOverride, setCollectOverride] = useState<boolean | null>(null);
  const [exemptionText, setExemptionText] = useState("");
  const [exemptionError, setExemptionError] = useState<string | undefined>();
  const listId = useId();
  const exemptions = useTaxExemptions();
  const working = busy || refreshing;

  const emailStatus = emailConsentStatus(emailConsent);
  const smsStatus = smsConsentStatus(smsConsent);
  const phoneOk = !!phone && normalizePhone(phone) !== null;
  const collectTax = collectOverride ?? !taxExempt;
  const labelOf = (value: string) => exemptions.options?.find((o) => o.value === value)?.label ?? humanizeExemption(value);
  const when = (iso: string | null | undefined) => (now && iso ? relativeDate(iso, now, timeZone) : "");

  /** Runs one write and shows its result. Returns the outcome so the caller can close a dialog or undo a switch. */
  async function run(path: string, method: "POST" | "PATCH" | "PUT" | "DELETE", body: unknown, okMessage: string): Promise<WriteOutcome> {
    setFeedback(null);
    setConflict(false);
    setBusy(true);
    const outcome = await adminWrite(path, method, body);
    setBusy(false);
    if (outcome.kind === "ok") {
      setFeedback({ kind: "ok", message: okMessage });
      refresh(() => router.refresh());
    } else if (outcome.kind === "pending") setFeedback({ kind: "pending", ...outcome.pending });
    else if (outcome.kind === "conflict") setConflict(true);
    else setFeedback({ kind: "error", message: mapApiErrors(outcome, []).general.join(" ") || "That didn't work. Try again." });
    return outcome;
  }

  async function toggleTax(collect: boolean) {
    setCollectOverride(collect);
    const outcome = await run(`/customers/${customerId}`, "PATCH", { taxExempt: !collect, expectedVersion: version }, collect ? "Tax will be collected for this customer." : "Tax will not be collected for this customer.");
    if (outcome.kind === "ok") {
      const nextVersion = typeof outcome.data?.version === "number" ? outcome.data.version : version + 1;
      setVersion(nextVersion);
    } else {
      setCollectOverride(null);
    }
  }

  async function addExemption() {
    const typed = exemptionText.trim().toLowerCase();
    const match = exemptions.options?.find((o) => o.label.toLowerCase() === typed || o.value.toLowerCase() === typed);
    if (!match) {
      setExemptionError("Choose an exemption from the list.");
      return;
    }
    if (taxExemptions.includes(match.value)) {
      setExemptionError("This customer already has that exemption.");
      return;
    }
    setExemptionError(undefined);
    const outcome = await run(`/customers/${customerId}/tax-exemptions`, "POST", { taxExemptions: [match.value] }, `Added ${match.label}.`);
    if (outcome.kind === "ok") setExemptionText("");
  }

  const available = (exemptions.options ?? []).filter((o) => !taxExemptions.includes(o.value));

  return (
    <Card title="Marketing and tax">
      <div className="space-y-5">
        <GovernedFeedback feedback={feedback} />
        {conflict && (
          <div role="alert" className="banner banner-warn flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="font-medium text-fg">This customer changed since you opened it.</p>
              <p className="mt-0.5 text-xs text-muted">Reload to see the latest details, then try again.</p>
            </div>
            <button type="button" className={btnSecondary} onClick={() => window.location.reload()}>
              Reload
            </button>
          </div>
        )}

        <section aria-labelledby={`${listId}-email`} className="space-y-2">
          <h3 id={`${listId}-email`} className="text-xs font-semibold uppercase tracking-wide text-muted">
            Email marketing
          </h3>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 max-w-full space-y-1">
              <p className="flex flex-wrap items-center gap-2 text-sm text-fg">
                <span className="min-w-0 max-w-full break-all">{email}</span>
                <Badge label={emailStatus.label} tone={emailStatus.tone} />
              </p>
              {emailConsent.consentUpdatedAt && when(emailConsent.consentUpdatedAt) && <p className="text-xs text-muted">Consent updated {when(emailConsent.consentUpdatedAt)}</p>}
            </div>
            <button
              type="button"
              data-archway-action="cm.customers.record_marketing_consent"
              className={btnSecondary}
              disabled={working}
              onClick={() => setDialog("email")}
            >
              Update email consent
            </button>
          </div>
        </section>

        <section aria-labelledby={`${listId}-sms`} className="space-y-2 border-t border-line pt-5">
          <h3 id={`${listId}-sms`} className="text-xs font-semibold uppercase tracking-wide text-muted">
            SMS marketing
          </h3>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 max-w-full space-y-1">
              <p className="flex flex-wrap items-center gap-2 text-sm text-fg">
                <span className="min-w-0 max-w-full break-all">{phone ?? "No phone number"}</span>
                <Badge label={smsStatus.label} tone={smsStatus.tone} />
              </p>
              {(smsConsent?.marketingState === "SUBSCRIBED" || smsConsent?.marketingState === "PENDING") && (
                <p className="text-xs text-muted">Opt-in level: {optInLevelLabel(smsConsent.marketingOptInLevel)}</p>
              )}
              {smsConsent?.consentUpdatedAt && when(smsConsent.consentUpdatedAt) && <p className="text-xs text-muted">Consent updated {when(smsConsent.consentUpdatedAt)}</p>}
            </div>
            <button type="button" className={btnSecondary} disabled={working || !phoneOk} onClick={() => setDialog("sms")}>
              Update SMS consent
            </button>
          </div>
          {!phoneOk && <p className="text-xs text-dim">Add a phone number in international format, for example +14155550123, to record SMS consent.</p>}
        </section>

        <section aria-labelledby={`${listId}-tax`} className="space-y-3 border-t border-line pt-5">
          <h3 id={`${listId}-tax`} className="text-xs font-semibold uppercase tracking-wide text-muted">
            Tax settings
          </h3>
          <SwitchField
            label="Collect tax"
            checked={collectTax}
            disabled={working}
            onChange={(c) => void toggleTax(c)}
            description="Turn this off for a customer who does not pay tax, such as a reseller. It applies at checkout once the customer is signed in to their account."
          />
          <p className="text-xs text-muted">Only the Collect tax switch changes prices. Exemptions below are a record of the certificates the customer holds, such as a reseller number. They do not change any price.</p>

          {taxExemptions.length > 0 && (
            <ul className="flex flex-wrap gap-1.5" aria-label="Tax exemptions on this customer">
              {taxExemptions.map((value) => (
                <li key={value} className="inline-flex items-center gap-1 rounded-full border border-line bg-surface-strong py-0.5 pl-2.5 pr-1 text-xs text-fg">
                  {labelOf(value)}
                  <button
                    type="button"
                    aria-label={`Remove ${labelOf(value)}`}
                    disabled={working}
                    onClick={() => void run(`/customers/${customerId}/tax-exemptions`, "DELETE", { taxExemptions: [value] }, `Removed ${labelOf(value)}.`)}
                    className="rounded-full px-1.5 py-0.5 text-muted hover:bg-hover hover:text-fg disabled:opacity-50"
                  >
                    <span aria-hidden="true">×</span>
                  </button>
                </li>
              ))}
            </ul>
          )}

          <div className="min-w-0 space-y-2">
            <TextField
              label="Add exemption"
              value={exemptionText}
              onChange={(v) => {
                setExemptionText(v);
                setExemptionError(undefined);
              }}
              list={listId}
              disabled={exemptions.options === null}
              placeholder={exemptions.options ? "Search exemptions, such as TX reseller" : exemptions.failed ? "The list could not be loaded" : "Loading…"}
              error={exemptionError ?? (exemptions.failed ? "The list of exemptions could not be loaded. Reload the page to try again." : undefined)}
              autoComplete="off"
            />
            <datalist id={listId}>
              {available.map((o) => (
                <option key={o.value} value={o.label} />
              ))}
            </datalist>
            <button type="button" className={btnSecondary} disabled={working || exemptions.options === null || exemptionText.trim() === ""} onClick={() => void addExemption()}>
              Add exemption
            </button>
          </div>
        </section>
      </div>

      {dialog === "email" && (
        <EmailConsentDialog
          current={emailConsent}
          onClose={() => setDialog(null)}
          onSave={async (state) => {
            const outcome = await run(
              `/customers/${customerId}/marketing-consent`,
              "POST",
              { state, source: "admin" },
              state === "subscribed" ? "The customer is now subscribed to marketing emails." : "The customer is now unsubscribed from marketing emails.",
            );
            if (outcome.kind === "ok" || outcome.kind === "pending") setDialog(null);
            else {
              setFeedback(null);
              setConflict(false);
            }
            return outcome;
          }}
        />
      )}
      {dialog === "sms" && (
        <SmsDialog
          current={smsConsent}
          onClose={() => setDialog(null)}
          onSave={async (state, level) => {
            const outcome = await run(
              `/customers/${customerId}/sms-marketing-consent`,
              "PUT",
              { smsMarketingConsent: { marketingState: state, ...(state === "UNSUBSCRIBED" ? {} : { marketingOptInLevel: level }) }, source: "admin" },
              "SMS consent updated.",
            );
            if (outcome.kind === "ok" || outcome.kind === "pending") setDialog(null);
            else {
              // The dialog shows the problem itself, so the card does not repeat it behind the dialog.
              setFeedback(null);
              setConflict(false);
            }
            return outcome;
          }}
        />
      )}
    </Card>
  );
}

type EmailConsentSelection = "" | EmailConsentState;
type EmailDialogStep = "form" | "confirm-subscribe";

export function EmailConsentDialog({
  current,
  onClose,
  onSave,
}: {
  current: EmailConsentRecord;
  onClose: () => void;
  onSave: (state: EmailConsentState) => Promise<WriteOutcome>;
}) {
  const [state, setState] = useState<EmailConsentSelection>("");
  const [step, setStep] = useState<EmailDialogStep>("form");
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const currentStatus = emailConsentStatus(current);

  async function save(nextState: EmailConsentState) {
    if (saving) return;
    setErrors([]);
    setSaving(true);
    const outcome = await onSave(nextState);
    setSaving(false);
    if (outcome.kind === "error") setErrors(mapApiErrors(outcome, []).general);
    else if (outcome.kind === "conflict") setErrors(["This customer changed since you opened it. Reload the page and try again."]);
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving || state === "") return;
    if (state === "subscribed") {
      setErrors([]);
      setStep("confirm-subscribe");
      return;
    }
    void save(state);
  }

  return (
    <Dialog title={step === "confirm-subscribe" ? "Subscribe to marketing emails" : "Update email consent"} onClose={onClose}>
      {step === "confirm-subscribe" ? (
        <>
          <div className="space-y-3">
            <p className="text-sm text-muted">
              Only do this if the customer agreed to receive marketing emails from your store. Your name and the time are recorded with the change.
            </p>
            <ErrorList messages={errors} />
          </div>
          <DialogActions>
            <button
              type="button"
              className={btnSecondary}
              disabled={saving}
              onClick={() => {
                setErrors([]);
                setStep("form");
              }}
            >
              Back
            </button>
            <button
              type="button"
              className={btnPrimary}
              data-archway-action="cm.customers.record_marketing_consent"
              disabled={saving}
              onClick={() => void save("subscribed")}
            >
              {saving ? "Subscribing…" : "Subscribe"}
            </button>
          </DialogActions>
        </>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <ErrorList messages={errors} />
          <p className="text-xs text-muted">
            Current status: <span className="font-medium text-fg">{currentStatus.label}</span>
          </p>
          <SelectField
            label="Email marketing"
            value={state}
            onChange={(v) => setState(v as EmailConsentSelection)}
            options={EMAIL_STATES}
            placeholder="Select a state"
          />
          <p className="text-xs text-muted">
            {state === "subscribed"
              ? "Only do this if the customer agreed to receive marketing emails from your store. You will confirm before saving."
              : state === "unsubscribed"
                ? "Record that this customer should not receive marketing emails. Your name and the time are recorded with the change."
                : "Choose a consent state to record. Your name and the time are recorded with the change."}
          </p>
          <DialogActions>
            <button type="button" className={btnSecondary} onClick={onClose}>
              Cancel
            </button>
            <button
              type="submit"
              className={btnPrimary}
              data-archway-action="cm.customers.record_marketing_consent"
              disabled={saving || state === ""}
            >
              {saving ? "Saving…" : state === "subscribed" ? "Continue" : "Save"}
            </button>
          </DialogActions>
        </form>
      )}
    </Dialog>
  );
}

function SmsDialog({
  current,
  onClose,
  onSave,
}: {
  current: SmsConsentRecord | null;
  onClose: () => void;
  onSave: (state: string, level: string) => Promise<WriteOutcome>;
}) {
  const [state, setState] = useState(SMS_STATES.some((s) => s.value === current?.marketingState) ? (current?.marketingState ?? "SUBSCRIBED") : "SUBSCRIBED");
  const [level, setLevel] = useState(OPT_IN_LEVELS.some((l) => l.value === current?.marketingOptInLevel) ? (current?.marketingOptInLevel ?? "SINGLE_OPT_IN") : "SINGLE_OPT_IN");
  const [errors, setErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setErrors([]);
    setSaving(true);
    const outcome = await onSave(state, level);
    setSaving(false);
    if (outcome.kind === "error") setErrors(mapApiErrors(outcome, []).general);
    else if (outcome.kind === "conflict") setErrors(["This customer changed since you opened it. Reload the page and try again."]);
  }

  return (
    <Dialog title="Update SMS consent" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <ErrorList messages={errors} />
        <SelectField label="SMS marketing" value={state} onChange={setState} options={SMS_STATES} />
        {state !== "UNSUBSCRIBED" && <SelectField label="Opt-in level" value={level} onChange={setLevel} options={OPT_IN_LEVELS} hint="How the customer agreed: one step, or after confirming a text." />}
        <DialogActions>
          <button type="button" className={btnSecondary} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={btnPrimary} disabled={saving}>
            {saving ? "Saving…" : "Save"}
          </button>
        </DialogActions>
      </form>
    </Dialog>
  );
}
