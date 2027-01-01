"use client";

// Small form, dialog and menu parts shared by the customer form, the address book, the consent and tax card and the account card.
// Kept in one file of the customers folder so the shared admin components stay untouched.

import { Disclosure } from "@archwayai/ui/ui";
import { Ellipsis, X } from "lucide-react";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { callAdminApi } from "../../../components/governed-notice.tsx";
import {
  fallbackCountries,
  isVersionConflict,
  type AddressFormValues,
  type CountryOption,
  type TaxExemptionOption,
  type Tone,
} from "../../../lib/customer-form-helpers.ts";
import { NativeSelect } from "../../../components/ui/native-select.tsx";

// ---- look ----------------------------------------------------------------------------------------------------------------------------------

const BTN = "inline-flex items-center justify-center gap-1.5 rounded-[var(--radius-sm)] px-3 min-h-8 py-1 text-[13px] leading-[18px] font-medium focus-visible:ring-2 focus-visible:ring-focus max-sm:min-h-11 disabled:cursor-not-allowed disabled:opacity-50";
export const btnPrimary = `${BTN} bg-primary text-on-primary hover:bg-primary-hover`;
export const btnSecondary = `${BTN} border border-line-strong bg-surface text-fg hover:bg-hover`;
export const btnDanger = `${BTN} bg-danger text-white hover:opacity-90`;
export const btnLink = "text-sm font-medium text-fg underline underline-offset-4 hover:text-muted disabled:opacity-50";

const inputClass = (invalid: boolean) =>
  `min-h-9 w-full min-w-0 rounded-[var(--radius-sm)] border bg-surface px-3 py-1.5 text-sm leading-5 text-fg placeholder:text-dim focus-visible:ring-2 focus-visible:ring-focus max-sm:min-h-11 disabled:cursor-not-allowed disabled:opacity-60 ${
    invalid ? "border-danger" : "border-line-strong"
  }`;

const TONE_CLASSES: Record<Tone, string> = {
  neutral: "border-line bg-surface-strong text-fg",
  success: "border-success/30 bg-success/10 text-success",
  warning: "border-warning/30 bg-warning/10 text-warning",
  danger: "border-danger/30 bg-danger/10 text-danger",
  info: "border-info/30 bg-info/10 text-info",
};

/** A status pill in sentence case (the shared StatusBadge capitalises every word). */
export function Badge({ label, tone = "neutral" }: { label: string; tone?: Tone | undefined }) {
  return <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${TONE_CLASSES[tone]}`}>{label}</span>;
}

// ---- fields --------------------------------------------------------------------------------------------------------------------------------

function describedBy(...ids: (string | false | undefined)[]): string | undefined {
  const list = ids.filter((i): i is string => !!i);
  return list.length ? list.join(" ") : undefined;
}

function FieldFrame({
  id,
  label,
  hint,
  error,
  hideLabel,
  children,
}: {
  id: string;
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
  hideLabel?: boolean | undefined;
  children: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <label htmlFor={id} className={hideLabel ? "sr-only" : "mb-1 block text-[13px] font-medium text-fg"}>
        {label}
      </label>
      {children}
      {hint && !error && (
        <p id={`${id}-hint`} className="mt-1 text-[13px] text-muted">
          {hint}
        </p>
      )}
      <p id={`${id}-error`} aria-live="polite" className="mt-1 text-[13px] text-danger empty:hidden">
        {error}
      </p>
    </div>
  );
}

export function TextField({
  label,
  value,
  onChange,
  error,
  hint,
  type = "text",
  inputMode,
  autoComplete,
  disabled,
  maxLength,
  placeholder,
  hideLabel,
  onKeyDown,
  onBlur,
  list,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | undefined;
  hint?: string | undefined;
  type?: "text" | "email" | "tel" | undefined;
  inputMode?: "text" | "tel" | "email" | "numeric" | undefined;
  autoComplete?: string | undefined;
  disabled?: boolean | undefined;
  maxLength?: number | undefined;
  placeholder?: string | undefined;
  hideLabel?: boolean | undefined;
  onKeyDown?: ((e: React.KeyboardEvent<HTMLInputElement>) => void) | undefined;
  onBlur?: (() => void) | undefined;
  list?: string | undefined;
}) {
  const id = useId();
  return (
    <FieldFrame id={id} label={label} hint={hint} error={error} hideLabel={hideLabel}>
      <input
        id={id}
        list={list}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        inputMode={inputMode}
        autoComplete={autoComplete}
        disabled={disabled}
        maxLength={maxLength}
        placeholder={placeholder}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(!!hint && !error && `${id}-hint`, `${id}-error`)}
        className={inputClass(!!error)}
      />
    </FieldFrame>
  );
}

export function TextAreaField({
  label,
  value,
  onChange,
  error,
  hint,
  rows = 4,
  maxLength,
  hideLabel,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | undefined;
  hint?: string | undefined;
  rows?: number | undefined;
  maxLength?: number | undefined;
  hideLabel?: boolean | undefined;
}) {
  const id = useId();
  return (
    <FieldFrame id={id} label={label} hint={hint} error={error} hideLabel={hideLabel}>
      <textarea
        id={id}
        value={value}
        rows={rows}
        maxLength={maxLength}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(!!hint && !error && `${id}-hint`, `${id}-error`)}
        className={inputClass(!!error)}
      />
    </FieldFrame>
  );
}

export function SelectField({
  label,
  value,
  onChange,
  options,
  error,
  hint,
  placeholder,
  disabled,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly { value: string; label: string }[];
  error?: string | undefined;
  hint?: string | undefined;
  placeholder?: string | undefined;
  disabled?: boolean | undefined;
}) {
  const id = useId();
  return (
    <FieldFrame id={id} label={label} hint={hint} error={error}>
      <NativeSelect
        id={id}
        value={value}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(!!hint && !error && `${id}-hint`, `${id}-error`)}
        className={inputClass(!!error)}
      >
        {placeholder !== undefined && <option value="">{placeholder}</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </NativeSelect>
    </FieldFrame>
  );
}

export function CheckboxField({
  label,
  checked,
  onChange,
  disabled,
  hint,
  error,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean | undefined;
  hint?: string | undefined;
  error?: string | undefined;
}) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="flex w-fit items-center gap-2.5 text-sm max-sm:min-h-11">
        <input
          id={id}
          type="checkbox"
          aria-invalid={error ? true : undefined}
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          aria-describedby={describedBy(!!hint && `${id}-hint`, !!error && `${id}-error`)}
          className="size-4 shrink-0 rounded border-line-strong accent-[var(--color-primary)] disabled:opacity-50"
        />
        <span className={disabled ? "text-muted" : "text-fg"}>{label}</span>
      </label>
      {hint && (
        <p id={`${id}-hint`} className="ml-6 mt-1 text-[13px] text-muted">
          {hint}
        </p>
      )}
      <p id={`${id}-error`} aria-live="polite" className="ml-6 mt-1 text-[13px] text-danger empty:hidden">
        {error}
      </p>
    </div>
  );
}

/** An on/off switch. The label names it for screen readers. */
export function SwitchField({
  label,
  checked,
  onChange,
  disabled,
  description,
  error,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean | undefined;
  description?: string | undefined;
  error?: string | undefined;
}) {
  const id = useId();
  return (
    <div>
      <div className="flex items-center justify-between gap-3">
        <p id={`${id}-label`} className="text-sm text-fg">
          {label}
        </p>
        <button
          type="button"
          role="switch"
          aria-checked={checked}
          aria-labelledby={`${id}-label`}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(!!description && `${id}-desc`, !!error && `${id}-error`)}
          disabled={disabled}
          onClick={() => onChange(!checked)}
          className="inline-flex shrink-0 items-center justify-end rounded-[var(--radius-sm)] focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50 max-sm:size-11"
        >
          <span aria-hidden="true" className={`inline-flex h-[18px] w-8 items-center rounded-full transition-colors ${checked ? "bg-primary" : "bg-line-strong"}`}>
            <span className={`size-3.5 rounded-full shadow transition-transform ${checked ? "translate-x-4 bg-on-primary" : "translate-x-0.5 bg-surface"}`} />
          </span>
        </button>
      </div>
      {description && (
        <p id={`${id}-desc`} className="mt-2 text-[13px] text-muted">
          {description}
        </p>
      )}
      <p id={`${id}-error`} aria-live="polite" className="mt-1 text-[13px] text-danger empty:hidden">{error}</p>
    </div>
  );
}

/** A list of messages that belong to no one field. Announced to screen readers as it appears. */
export function ErrorList({ messages }: { messages: readonly string[] }) {
  if (messages.length === 0) return null;
  return (
    <div role="alert" className="banner banner-err">
      {messages.map((m) => (
        <p key={m} className="text-sm font-medium">
          {m}
        </p>
      ))}
    </div>
  );
}

// ---- address fields ------------------------------------------------------------------------------------------------------------------------

/**
 * Offer a province list when the engine provides one. Otherwise accept free text.
 * Look up errors by `${errorPrefix}${field}`.
 */
export function AddressFields({
  compact = false,
  values,
  onChange,
  errors,
  errorPrefix = "",
  countries,
  loaded,
}: {
  compact?: boolean;
  values: AddressFormValues;
  onChange: (patch: Partial<AddressFormValues>) => void;
  errors: Record<string, string>;
  errorPrefix?: string | undefined;
  countries: readonly CountryOption[];
  loaded: boolean;
}) {
  const err = (k: keyof AddressFormValues) => errors[`${errorPrefix}${k}`];
  const country = countries.find((c) => c.code === values.countryCode);
  const provinces = loaded && country ? country.provinces.map((p) => ({ value: p, label: p })) : [];
  const extraFields = [values.firstName, values.lastName, values.company, values.address2, values.phone];
  const filled = extraFields.filter((value) => value.trim()).length;
  const recipient = (
    <>
      <TextField label="First name" value={values.firstName} onChange={(v) => onChange({ firstName: v })} error={err("firstName")} autoComplete="off" />
      <TextField label="Last name" value={values.lastName} onChange={(v) => onChange({ lastName: v })} error={err("lastName")} autoComplete="off" />
      <div className="sm:col-span-2">
        <TextField label="Company" value={values.company} onChange={(v) => onChange({ company: v })} error={err("company")} autoComplete="off" />
      </div>
    </>
  );
  const apartment = (
    <div className="sm:col-span-2">
      <TextField label="Apartment, suite, etc." value={values.address2} onChange={(v) => onChange({ address2: v })} error={err("address2")} autoComplete="off" />
    </div>
  );
  const postalCode = (
    <TextField label="Postal code" placeholder="Postal code" value={values.zip} onChange={(v) => onChange({ zip: v })} error={err("zip")} autoComplete="off" />
  );
  const phone = (
    <TextField label="Phone" type="tel" inputMode="tel" value={values.phone} onChange={(v) => onChange({ phone: v })} error={err("phone")} autoComplete="off" />
  );
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div className="sm:col-span-2">
        <SelectField
          label="Country/region"
          value={values.countryCode}
          onChange={(v) => onChange({ countryCode: v, provinceCode: "" })}
          options={countries.map((c) => ({ value: c.code, label: c.name }))}
          placeholder="Select a country or region"
          error={err("countryCode")}
        />
      </div>
      {!compact && recipient}
      <div className="sm:col-span-2">
        <TextField label="Address" placeholder="Street and number" value={values.address1} onChange={(v) => onChange({ address1: v })} error={err("address1")} autoComplete="off" />
      </div>
      {!compact && apartment}
      <TextField label="City" placeholder="City" value={values.city} onChange={(v) => onChange({ city: v })} error={err("city")} autoComplete="off" />
      {compact && postalCode}
      {provinces.length > 0 ? (
        <SelectField label="Province or state" value={values.provinceCode} onChange={(v) => onChange({ provinceCode: v })} options={provinces} placeholder="Select" error={err("provinceCode")} />
      ) : (
        <TextField label="Province or state" value={values.provinceCode} onChange={(v) => onChange({ provinceCode: v })} error={err("provinceCode")} autoComplete="off" />
      )}
      {compact ? (
        <Disclosure
          className="sm:col-span-2"
          summary={
            <span className="inline-flex flex-col justify-center gap-0.5 text-left max-sm:min-h-11">
              <span>{filled ? `More address details (${filled} filled in)` : "More address details"}</span>
              <span className="text-[13px] font-normal text-muted">Recipient, company, apartment and phone</span>
            </span>
          }
          openOnError
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {recipient}
            {apartment}
            {phone}
          </div>
        </Disclosure>
      ) : (
        <>
          {postalCode}
          {phone}
        </>
      )}
    </div>
  );
}

// ---- dialog --------------------------------------------------------------------------------------------------------------------------------

/**
 * A modal on the browser's own <dialog>: it traps focus, closes on Escape and gives focus back to the button that opened it.
 * Mount it only while it should show; `onClose` runs when it closes by any route.
 */
export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const downOnBackdrop = useRef(false);
  const titleId = useId();

  useEffect(() => {
    const dialog = ref.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (dialog && !dialog.open) dialog.showModal();
    // Whatever way the dialog goes away, focus returns to the button that opened it.
    return () => {
      if (opener && opener.isConnected) opener.focus();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      onMouseDown={(e) => {
        downOnBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (downOnBackdrop.current && e.target === e.currentTarget) e.currentTarget.close();
        downOnBackdrop.current = false;
      }}
      className="m-auto max-h-[90vh] w-[min(34rem,calc(100vw-2rem))] overflow-y-auto rounded-[var(--radius-lg)] border border-line bg-surface p-0 text-fg shadow-xl backdrop:bg-black/50"
    >
      <div className="flex items-center justify-between border-b border-line px-5 py-3">
        <h2 id={titleId} className="text-sm font-semibold">
          {title}
        </h2>
        <button
          type="button"
          aria-label="Close"
          onClick={() => ref.current?.close()}
          className="rounded-[var(--radius-sm)] p-1 text-muted hover:bg-hover hover:text-fg"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>
      <div className="p-5">{children}</div>
    </dialog>
  );
}

/** Buttons at the foot of a dialog: Cancel on the left of the main action. */
export function DialogActions({ children }: { children: ReactNode }) {
  return <div className="mt-5 flex flex-wrap items-center justify-end gap-2">{children}</div>;
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  busyLabel,
  busy,
  danger,
  errors,
  onConfirm,
  onClose,
}: {
  title: string;
  message: string;
  confirmLabel: string;
  busyLabel: string;
  busy: boolean;
  danger?: boolean | undefined;
  errors?: readonly string[] | undefined;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog title={title} onClose={onClose}>
      <div className="space-y-3">
        <p className="text-sm text-muted">{message}</p>
        <ErrorList messages={errors ?? []} />
      </div>
      <DialogActions>
        <button type="button" className={btnSecondary} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className={danger ? btnDanger : btnPrimary} disabled={busy} onClick={onConfirm}>
          {busy ? busyLabel : confirmLabel}
        </button>
      </DialogActions>
    </Dialog>
  );
}

// ---- menu ----------------------------------------------------------------------------------------------------------------------------------

export type MenuItem = { label: string; onSelect: () => void; danger?: boolean | undefined; hidden?: boolean | undefined };

/** A "..." button that opens a menu. Arrow keys move, Escape closes and returns focus, Tab and an outside click close. */
export function KebabMenu({ label, items }: { label: string; items: readonly MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const visible = items.filter((i) => !i.hidden);

  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const away = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !button.current?.contains(t)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const nodes = Array.from(menu.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    const at = nodes.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => {
      e.preventDefault();
      nodes[(n + nodes.length) % nodes.length]?.focus();
    };
    if (e.key === "ArrowDown") go(at + 1);
    else if (e.key === "ArrowUp") go(at - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(nodes.length - 1);
    else if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      button.current?.focus();
    } else if (e.key === "Tab") setOpen(false);
  }

  if (visible.length === 0) return null;
  return (
    <div className="relative">
      <button
        ref={button}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className="rounded-[var(--radius-sm)] p-1.5 text-muted hover:bg-hover hover:text-fg"
      >
        <Ellipsis className="size-4" aria-hidden="true" />
      </button>
      {open && (
        <div
          ref={menu}
          role="menu"
          aria-label={label}
          onKeyDown={onKeyDown}
          className="absolute right-0 top-full z-20 mt-1 min-w-48 rounded-[var(--radius-md)] border border-line bg-surface py-1 shadow-lg"
        >
          {visible.map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                setOpen(false);
                button.current?.focus();
                item.onSelect();
              }}
              className={`block w-full px-3 py-1.5 text-left text-sm hover:bg-hover focus-visible:bg-hover ${item.danger ? "text-danger" : "text-fg"}`}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---- clock ---------------------------------------------------------------------------------------------------------------------------------

let loadedAt: Date | null = null;
const noSubscription = () => () => {};
const clientNow = () => (loadedAt ??= new Date());

/** The time this page was opened, in the browser only. Null while rendering on the server, so a date never differs between the two renders. */
export function useNow(): Date | null {
  return useSyncExternalStore(noSubscription, clientNow, () => null);
}

// ---- calls to the admin API ----------------------------------------------------------------------------------------------------------------

export type WriteOutcome =
  | { kind: "ok"; status: number; data: Record<string, unknown> | null }
  | { kind: "pending"; pending: { requestId: string; reason: string; level?: number } }
  | { kind: "conflict" }
  | { kind: "error"; status: number; error: string | null; data: unknown };

/** One write to the admin API with a fresh Idempotency-Key. Never throws: a network failure is an error outcome. */
export async function adminWrite(path: string, method: "POST" | "PATCH" | "PUT" | "DELETE", body?: unknown): Promise<WriteOutcome> {
  try {
    const res = await callAdminApi<Record<string, unknown>>(path, {
      method,
      ...(body !== undefined ? { body } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
    if (res.pending) return { kind: "pending", pending: res.pending };
    if (res.ok) return { kind: "ok", status: res.status, data: res.data };
    if (isVersionConflict(res.status, res.error)) return { kind: "conflict" };
    return { kind: "error", status: res.status, error: res.error, data: res.data };
  } catch {
    return { kind: "error", status: 0, error: "We couldn't reach the server. Check your connection and try again.", data: null };
  }
}

// ---- reference lists -----------------------------------------------------------------------------------------------------------------------

let countriesRequest: Promise<CountryOption[] | null> | null = null;
let exemptionsRequest: Promise<TaxExemptionOption[] | null> | null = null;

async function loadList<T>(path: string, pick: (data: Record<string, unknown>) => T[] | null): Promise<T[] | null> {
  try {
    const res = await callAdminApi<Record<string, unknown>>(path);
    return res.ok && res.data ? pick(res.data) : null;
  } catch {
    return null;
  }
}

/**
 * The countries and their provinces (GET /countries), loaded once for the page. `loaded` is false when the engine's list could not be
 * read: the list then comes from the browser's own region names and every province is typed as free text.
 */
export function useCountries(): { countries: CountryOption[]; loaded: boolean } {
  const [state, setState] = useState<{ countries: CountryOption[]; loaded: boolean } | null>(null);
  useEffect(() => {
    let alive = true;
    countriesRequest ??= loadList<CountryOption>("/countries", (d) => (Array.isArray(d.countries) ? (d.countries as CountryOption[]) : null));
    void countriesRequest.then((list) => {
      if (!list) countriesRequest = null;
      if (alive) setState(list ? { countries: list, loaded: true } : { countries: fallbackCountries(), loaded: false });
    });
    return () => {
      alive = false;
    };
  }, []);
  return state ?? { countries: [], loaded: false };
}

/** The tax exemptions a merchant can add (GET /tax-exemptions), loaded once for the page. Null until loaded or when it cannot be read. */
export function useTaxExemptions(): { options: TaxExemptionOption[] | null; failed: boolean } {
  const [state, setState] = useState<{ options: TaxExemptionOption[] | null; failed: boolean }>({ options: null, failed: false });
  useEffect(() => {
    let alive = true;
    exemptionsRequest ??= loadList<TaxExemptionOption>("/tax-exemptions", (d) => (Array.isArray(d.taxExemptions) ? (d.taxExemptions as TaxExemptionOption[]) : null));
    void exemptionsRequest.then((list) => {
      if (!list) exemptionsRequest = null;
      if (alive) setState({ options: list, failed: !list });
    });
    return () => {
      alive = false;
    };
  }, []);
  return state;
}
