"use client";

// Add, edit and delete a saved package. Each runs one governed write through the server action, like the fulfillment service dialogs.
import { useId, useRef, useState } from "react";
import { CheckboxRow, Field, SelectInput, TextInput } from "../../../../components/settings-kit.tsx";
import { ActionDialog, useShippingWrite } from "./fulfillment-services-dialogs.tsx";
import { savedPackageAction } from "./shipping-profiles-actions.ts";
import {
  EMPTY_PACKAGE_FORM, PACKAGE_KINDS, PACKAGE_KIND_LABELS, PACKAGE_NAME_MAX, packageBody, packageFormFor, validatePackageForm, type PackageForm, type PackageKind, type PackageView,
} from "./saved-packages-model.ts";

type DialogProps = { open: boolean; onOpenChange: (open: boolean) => void };
const KIND_OPTIONS = PACKAGE_KINDS.map((value) => ({ value, label: PACKAGE_KIND_LABELS[value] }));
const SIDES = [["lengthMm", "Length"], ["widthMm", "Width"], ["heightMm", "Height"]] as const;

export function PackageDialog({ open, onOpenChange, pkg }: DialogProps & { pkg?: PackageView | undefined }) {
  const id = useId();
  const write = useShippingWrite(() => onOpenChange(false), savedPackageAction);
  const [form, setForm] = useState<PackageForm>(pkg ? packageFormFor(pkg) : EMPTY_PACKAGE_FORM);
  const [errors, setErrors] = useState<Partial<Record<keyof PackageForm, string>>>({});
  // One key per distinct request, so sending the same package again after a lost answer is not applied twice.
  const key = useRef<{ request: string; key: string } | null>(null);
  const set = <K extends keyof PackageForm>(name: K, value: PackageForm[K]) => { setForm((f) => ({ ...f, [name]: value })); setErrors((e) => ({ ...e, [name]: undefined })); };
  const engineErrors = write.outcome?.kind === "error" ? write.outcome.fields : {};
  const errorOf = (name: keyof PackageForm) => errors[name] ?? engineErrors[name];

  function submit() {
    const found = validatePackageForm(form);
    setErrors(found);
    if (Object.keys(found).length) return;
    if (form.isDefault && !pkg?.isDefault && !window.confirm("Use this package for live carrier rates? It replaces any current default.")) return;
    if (pkg) return void write.run({ kind: "update", pkg, form });
    const request = JSON.stringify(packageBody(form));
    if (key.current?.request !== request) key.current = { request, key: crypto.randomUUID() };
    void write.run({ kind: "create", form, idempotencyKey: key.current.key });
  }

  return (
    <ActionDialog open={open} onOpenChange={onOpenChange} title={pkg ? "Edit package" : "Add shipping package"} action={pkg ? "cm.package.update" : "cm.package.create"}
      submitLabel={pkg ? "Save" : "Add package"} busyLabel="Saving…" busy={write.busy} outcome={write.outcome} onReload={write.reload} onSubmit={submit}>
      <Field id={`${id}-name`} label="Name" help="Up to 120 characters." error={errorOf("name")}>
        <TextInput id={`${id}-name`} value={form.name} placeholder="Small box" error={errorOf("name")} onChange={(v) => set("name", v.slice(0, PACKAGE_NAME_MAX + 1))} />
      </Field>
      <Field id={`${id}-kind`} label="Type">
        <SelectInput id={`${id}-kind`} value={form.kind} options={KIND_OPTIONS} onChange={(v) => set("kind", v as PackageKind)} />
      </Field>
      <div className="grid gap-3">
        {SIDES.map(([field, label]) => (
          <Field key={field} id={`${id}-${field}`} label={label} error={errorOf(field)}>
            <div className="relative">
              <TextInput id={`${id}-${field}`} type="number" value={form[field]} error={errorOf(field)} onChange={(v) => set(field, v)} />
              <span className="pointer-events-none absolute inset-y-0 right-8 flex items-center text-xs text-muted">mm</span>
            </div>
          </Field>
        ))}
      </div>
      <Field id={`${id}-weight`} label="Empty weight" help="Optional, 0 to 100,000 grams. Added to the items' weight when rates are quoted." error={errorOf("emptyWeightGrams")}>
        <div className="relative">
          <TextInput id={`${id}-weight`} type="number" value={form.emptyWeightGrams} error={errorOf("emptyWeightGrams")} onChange={(v) => set("emptyWeightGrams", v)} />
          <span className="pointer-events-none absolute inset-y-0 right-8 flex items-center text-xs text-muted">g</span>
        </div>
      </Field>
      <CheckboxRow id={`${id}-default`} checked={form.isDefault} onChange={(v) => set("isDefault", v)} label="Use as the default package"
        help="Live carrier rates pack items in the default package. Another default package loses the mark." />
      <p className="text-xs text-muted">Each side must be 1 to 5,000 mm.</p>
    </ActionDialog>
  );
}

export function DeletePackageDialog({ open, onOpenChange, pkg }: DialogProps & { pkg: PackageView }) {
  const write = useShippingWrite(() => onOpenChange(false), savedPackageAction);
  return (
    <ActionDialog open={open} onOpenChange={onOpenChange} title="Delete package" action="cm.package.delete" submitLabel="Delete" busyLabel="Deleting…"
      busy={write.busy} outcome={write.outcome} onReload={write.reload} danger onSubmit={() => void write.run({ kind: "delete", pkg })}>
      <p className="text-sm">{`Delete ${pkg.name}?${pkg.isDefault ? " It is the default package, so live rates stop using a package until you choose another." : ""}`}</p>
    </ActionDialog>
  );
}

/** Makes a package the default straight from the row menu. */
export function MakeDefaultDialog({ open, onOpenChange, pkg }: DialogProps & { pkg: PackageView }) {
  const write = useShippingWrite(() => onOpenChange(false), savedPackageAction);
  return (
    <ActionDialog confirmation open={open} onOpenChange={onOpenChange} title="Set default package" action="cm.package.update" submitLabel="Set as default" busyLabel="Saving…"
      busy={write.busy} outcome={write.outcome} onReload={write.reload} onSubmit={() => void write.run({ kind: "make_default", pkg })}>
      <p className="text-sm">{`Use ${pkg.name} as the default package? The current default loses the mark.`}</p>
    </ActionDialog>
  );
}
