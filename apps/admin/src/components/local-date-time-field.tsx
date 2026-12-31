"use client";

import { Input } from "@archwayai/ui/ui";

/** Keep the browser's local-time editor and validity checks when the field has focus. */
export function LocalDateTimeField({ label, inputLabel, value, placeholder, required, onChange }: {
  label: string;
  inputLabel: string;
  value: string;
  placeholder?: string;
  required?: boolean;
  onChange: (value: string) => void;
}) {
  const date = value ? new Date(value) : null;
  const display = date && Number.isFinite(date.getTime())
    ? date.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" })
    : placeholder;
  return (
    <label className="block space-y-1 text-[13px]">
      <span className="font-medium">{label}</span>
      <span className="relative block">
        <Input aria-label={inputLabel} type="datetime-local" value={value} required={required}
          className="peer w-full min-w-0" onChange={event => onChange(event.target.value)} />
        <span aria-hidden="true" className={`pointer-events-none absolute inset-px flex items-center rounded-[var(--radius-sm)] bg-bg px-3 text-sm peer-focus:hidden ${value ? "text-fg" : "text-dim"}`}>
          {display}
        </span>
      </span>
    </label>
  );
}
