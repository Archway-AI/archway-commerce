"use client";

// Each saved address has a menu to edit it, make it the default or delete it.
// The card header opens the Add address dialog.

import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import { Card } from "../../../../components/ui.tsx";
import { GovernedFeedback, type ActionFeedback } from "../../../../components/governed-notice.tsx";
import {
  addressBody,
  addressFromRecord,
  emptyAddress,
  formatAddressLines,
  mapApiErrors,
  validateAddress,
  type AddressFormValues,
  type AddressRecord,
} from "../../../../lib/customer-form-helpers.ts";
import {
  AddressFields,
  Badge,
  CheckboxField,
  ConfirmDialog,
  Dialog,
  DialogActions,
  ErrorList,
  KebabMenu,
  adminWrite,
  btnPrimary,
  btnSecondary,
  useCountries,
} from "../customer-ui.tsx";

const ADDRESS_KEYS = ["countryCode", "firstName", "lastName", "company", "address1", "address2", "city", "provinceCode", "zip", "phone"];

type Done = { kind: "ok"; message: string } | { kind: "pending"; pending: { requestId: string; reason: string; level?: number } };

export function AddressBook({ customerId, addresses }: { customerId: string; addresses: AddressRecord[] }) {
  const router = useRouter();
  const [dialog, setDialog] = useState<{ address: AddressRecord | null } | null>(null);
  const [deleting, setDeleting] = useState<AddressRecord | null>(null);
  const [deleteErrors, setDeleteErrors] = useState<string[]>([]);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busy, setBusy] = useState(false);
  const [refreshing, refresh] = useTransition();
  const working = busy || refreshing;

  function finish(done: Done) {
    setFeedback(done.kind === "ok" ? { kind: "ok", message: done.message } : { kind: "pending", ...done.pending });
    if (done.kind === "ok") refresh(() => router.refresh());
  }

  async function setDefault(address: AddressRecord) {
    setFeedback(null);
    setBusy(true);
    const outcome = await adminWrite(`/customers/${customerId}/default-address`, "PUT", { addressId: address.id });
    setBusy(false);
    if (outcome.kind === "ok") finish({ kind: "ok", message: "Default address updated." });
    else if (outcome.kind === "pending") finish({ kind: "pending", pending: outcome.pending });
    else setFeedback({ kind: "error", message: outcome.kind === "error" ? (mapApiErrors(outcome, []).general[0] ?? "We couldn't change the default address.") : "This customer changed. Reload the page and try again." });
  }

  async function remove() {
    if (!deleting) return;
    setDeleteErrors([]);
    setBusy(true);
    const outcome = await adminWrite(`/customers/${customerId}/addresses/${deleting.id}`, "DELETE");
    setBusy(false);
    if (outcome.kind === "ok") {
      setDeleting(null);
      finish({ kind: "ok", message: "Address deleted." });
    } else if (outcome.kind === "pending") {
      setDeleting(null);
      finish({ kind: "pending", pending: outcome.pending });
    } else {
      setDeleteErrors(outcome.kind === "error" ? mapApiErrors(outcome, []).general : ["We couldn't delete this address."]);
    }
  }

  return (
    <Card
      title="Addresses"
      actions={
        <button type="button" className={btnSecondary} onClick={() => setDialog({ address: null })} disabled={working}>
          Add address
        </button>
      }
    >
      <div className="space-y-4">
        <GovernedFeedback feedback={feedback} />
        {addresses.length === 0 ? (
          <p className="text-sm text-muted">This customer has no saved addresses.</p>
        ) : (
          <ul className="divide-y divide-line">
            {addresses.map((a) => {
              const name = [a.firstName, a.lastName].filter(Boolean).join(" ");
              const lines = formatAddressLines(a);
              return (
                <li key={a.id} className="flex items-start justify-between gap-3 py-3 first:pt-0 last:pb-0">
                  <address className="min-w-0 text-sm not-italic leading-6 text-fg">
                    <p className="flex flex-wrap items-center gap-2">
                      {name && <span className="font-medium">{name}</span>}
                      {a.isDefault && <Badge label="Default" tone="info" />}
                    </p>
                    {a.company && <p>{a.company}</p>}
                    {lines.map((l) => (
                      <p key={l}>{l}</p>
                    ))}
                    {a.phone && <p className="text-muted">{a.phone}</p>}
                  </address>
                  <KebabMenu
                    label={`Actions for ${name || a.address1 || "this address"}`}
                    items={[
                      { label: "Edit", onSelect: () => setDialog({ address: a }) },
                      { label: "Set as default address", onSelect: () => void setDefault(a), hidden: a.isDefault },
                      {
                        label: "Delete",
                        danger: true,
                        onSelect: () => {
                          setDeleteErrors([]);
                          setDeleting(a);
                        },
                      },
                    ]}
                  />
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {dialog && (
        <AddressDialog
          customerId={customerId}
          address={dialog.address}
          hasOthers={addresses.some((a) => a.id !== dialog.address?.id)}
          onClose={() => setDialog(null)}
          onDone={(done) => {
            setDialog(null);
            finish(done);
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title="Delete address"
          message={`Delete this address${deleting.address1 ? ` (${deleting.address1})` : ""}? This can't be undone.`}
          confirmLabel="Delete"
          busyLabel="Deleting…"
          busy={busy}
          danger
          errors={deleteErrors}
          onConfirm={() => void remove()}
          onClose={() => setDeleting(null)}
        />
      )}
    </Card>
  );
}

function AddressDialog({
  customerId,
  address,
  hasOthers,
  onClose,
  onDone,
}: {
  customerId: string;
  address: AddressRecord | null;
  hasOthers: boolean;
  onClose: () => void;
  onDone: (done: Done) => void;
}) {
  const [values, setValues] = useState<AddressFormValues>(() => (address ? addressFromRecord(address) : emptyAddress()));
  const [setAsDefault, setSetAsDefault] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [general, setGeneral] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const { countries, loaded } = useCountries();

  function change(patch: Partial<AddressFormValues>) {
    setValues((v) => ({ ...v, ...patch }));
    setErrors((prev) => {
      const next = { ...prev };
      for (const k of Object.keys(patch)) delete next[k];
      return next;
    });
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    setGeneral([]);
    const problems = validateAddress(values, loaded ? countries : undefined);
    if (Object.keys(problems).length > 0) {
      setErrors(problems);
      return;
    }
    setSaving(true);
    const body = { address: addressBody(values), ...(setAsDefault ? { setAsDefault: true } : {}) };
    const outcome = address
      ? await adminWrite(`/customers/${customerId}/addresses/${address.id}`, "PATCH", body)
      : await adminWrite(`/customers/${customerId}/addresses`, "POST", body);
    setSaving(false);
    if (outcome.kind === "ok") onDone({ kind: "ok", message: address ? "Address updated." : "Address added." });
    else if (outcome.kind === "pending") onDone({ kind: "pending", pending: outcome.pending });
    else if (outcome.kind === "conflict") setGeneral(["This customer changed since you opened it. Reload the page and try again."]);
    else {
      const mapped = mapApiErrors(outcome, ADDRESS_KEYS);
      setErrors(mapped.fields);
      setGeneral(mapped.general);
    }
  }

  return (
    <Dialog title={address ? "Edit address" : "Add address"} onClose={onClose}>
      <form onSubmit={submit} noValidate className="space-y-4">
        <ErrorList messages={general} />
        <AddressFields values={values} onChange={change} errors={errors} countries={countries} loaded={loaded} />
        {hasOthers && !address?.isDefault && (
          <CheckboxField label="Set as the default address" checked={setAsDefault} onChange={setSetAsDefault} />
        )}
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
