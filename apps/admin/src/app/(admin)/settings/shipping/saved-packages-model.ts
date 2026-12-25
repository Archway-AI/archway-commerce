// Pure logic for the saved packages card: what the engine answers with (src/fulfillment/packages.ts packageView), the form's checks (the engine's own
// limits), and the requests each operation becomes. No React, fetch or next/* here, so a test can run all of it.
import type { SaveOutcome } from "../../../../components/settings-kit.tsx";
import type { EngineAnswer } from "./fulfillment-services-model.ts";
import { UUID, catalogOutcome, type CatalogRequest } from "./shipping-profiles-model.ts";

export const PACKAGE_KINDS = ["box", "envelope", "soft_package"] as const;
export type PackageKind = (typeof PACKAGE_KINDS)[number];
export const PACKAGE_KIND_LABELS: Record<PackageKind, string> = { box: "Box", envelope: "Envelope", soft_package: "Soft package" };
export const PACKAGE_NAME_MAX = 120;
export const MAX_SIDE_MM = 5000;
export const MAX_EMPTY_WEIGHT_GRAMS = 100_000;

export type PackageRecord = { id: string; name: string; kind: PackageKind; lengthMm: number; widthMm: number; heightMm: number; emptyWeightGrams: number; isDefault: boolean; version: number };
export type PackagesResponse = { packages: PackageRecord[] };
export type PackageView = PackageRecord;

export const toPackageView = (r: PackageRecord): PackageView => ({
  id: String(r.id), name: String(r.name), kind: PACKAGE_KINDS.includes(r.kind) ? r.kind : "box", lengthMm: Number(r.lengthMm), widthMm: Number(r.widthMm),
  heightMm: Number(r.heightMm), emptyWeightGrams: Number(r.emptyWeightGrams), isDefault: r.isDefault === true, version: Number(r.version),
});

/** Numbers are typed as text and read when the form is sent. */
export type PackageForm = { name: string; kind: PackageKind; lengthMm: string; widthMm: string; heightMm: string; emptyWeightGrams: string; isDefault: boolean };
export const EMPTY_PACKAGE_FORM: PackageForm = { name: "", kind: "box", lengthMm: "", widthMm: "", heightMm: "", emptyWeightGrams: "", isDefault: false };

export const packageFormFor = (p: PackageView): PackageForm => ({
  name: p.name, kind: p.kind, lengthMm: String(p.lengthMm), widthMm: String(p.widthMm), heightMm: String(p.heightMm), emptyWeightGrams: String(p.emptyWeightGrams), isDefault: p.isDefault,
});

const wholeNumber = (raw: string, min: number, max: number): number | null => (/^\d+$/.test(raw.trim()) && Number(raw) >= min && Number(raw) <= max ? Number(raw) : null);

export function validatePackageForm(form: PackageForm): Partial<Record<keyof PackageForm, string>> {
  const errors: Partial<Record<keyof PackageForm, string>> = {};
  const name = form.name.trim();
  if (!name) errors.name = "Enter a name.";
  else if (name.length > PACKAGE_NAME_MAX) errors.name = `Use at most ${PACKAGE_NAME_MAX} characters.`;
  for (const side of ["lengthMm", "widthMm", "heightMm"] as const) {
    if (wholeNumber(form[side], 1, MAX_SIDE_MM) === null) errors[side] = `Enter a whole number from 1 to ${MAX_SIDE_MM}.`;
  }
  if (form.emptyWeightGrams.trim() && wholeNumber(form.emptyWeightGrams, 0, MAX_EMPTY_WEIGHT_GRAMS) === null) {
    errors.emptyWeightGrams = `Enter a whole number from 0 to ${MAX_EMPTY_WEIGHT_GRAMS}.`;
  }
  return errors;
}

/** A valid form as the engine's fields. A blank weight is 0. */
export const packageBody = (form: PackageForm) => ({
  name: form.name.trim(), kind: form.kind, lengthMm: Number(form.lengthMm), widthMm: Number(form.widthMm), heightMm: Number(form.heightMm),
  emptyWeightGrams: Number(form.emptyWeightGrams.trim() || 0), isDefault: form.isDefault,
});

export type PackageOp =
  | { kind: "create"; form: PackageForm; idempotencyKey: string }
  | { kind: "update"; pkg: PackageView; form: PackageForm }
  | { kind: "make_default"; pkg: PackageView }
  | { kind: "delete"; pkg: PackageView };

/** The one place an operation becomes an engine request. Checks the form again: a server action can be called with anything. */
export function packageRequest(op: PackageOp): CatalogRequest | { problem: string } {
  if (op.kind === "create") {
    const first = Object.values(validatePackageForm(op.form))[0];
    return first ? { problem: first } : { method: "POST", path: "/packages", body: packageBody(op.form), idempotencyKey: op.idempotencyKey };
  }
  const { pkg } = op;
  if (!UUID.test(pkg.id)) return { problem: "Unknown package." };
  const path = `/packages/${pkg.id}`;
  if (op.kind === "delete") return { method: "DELETE", path, body: { expectedVersion: pkg.version } };
  if (op.kind === "make_default") return pkg.isDefault ? { problem: "Nothing changed." } : { method: "PATCH", path, body: { isDefault: true, expectedVersion: pkg.version } };
  const first = Object.values(validatePackageForm(op.form))[0];
  if (first) return { problem: first };
  const next = packageBody(op.form);
  const body = Object.fromEntries(Object.entries(next).filter(([key, value]) => pkg[key as keyof PackageView] !== value));
  return Object.keys(body).length ? { method: "PATCH", path, body: { ...body, expectedVersion: pkg.version } } : { problem: "Nothing changed." };
}

export const packageOutcome = (res: EngineAnswer): SaveOutcome => catalogOutcome(res, "package");
