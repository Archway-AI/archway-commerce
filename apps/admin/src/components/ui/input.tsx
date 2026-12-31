import * as React from "react";
import { cn } from "../../lib/cn.ts";

export function Input({ className, type = "text", ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "flex h-9 w-full rounded-[var(--radius-sm)] border border-[var(--ds-edge)] bg-bg px-2.5 py-1 text-sm text-fg placeholder:text-dim transition-colors outline-none focus-visible:border-fg focus-visible:ring-2 focus-visible:ring-focus/25 disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export function MoneyInput({ currency, className, ...props }: React.ComponentProps<"input"> & { currency: string }) {
  const sign = /^[A-Z]{3}$/.test(currency)
    ? new Intl.NumberFormat("en-US", { style: "currency", currency }).formatToParts(1).find(part => part.type === "currency")?.value
    : currency;
  return (
    <span className="relative block">
      <span aria-hidden className="pointer-events-none absolute inset-y-0 left-2 flex items-center text-xs text-muted">{sign}</span>
      <input {...props} inputMode="decimal" className={cn(className, (sign?.length ?? 0) > 1 ? "pl-12" : "pl-6")} />
    </span>
  );
}

export function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex min-h-[72px] w-full rounded-[var(--radius-sm)] border border-[var(--ds-edge)] bg-bg px-2.5 py-1.5 text-[13px] text-fg placeholder:text-dim transition-colors outline-none focus-visible:border-fg focus-visible:ring-2 focus-visible:ring-focus/25 disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export function Label({ className, ...props }: React.ComponentProps<"label">) {
  return (
    <label
      data-slot="label"
      className={cn("mb-1 block text-xs font-medium text-fg", className)}
      {...props}
    />
  );
}

/** Keep browser validation and keyboard editing while showing a locale-independent calendar date at rest. */
export function DateField({ value, className, ...props }: React.ComponentProps<"input"> & { value: string }) {
  const date = new Date(value);
  const formatted = Number.isFinite(date.getTime()) && new Intl.DateTimeFormat("en-GB", {
    day: "numeric", month: "short", year: "numeric", timeZone: "UTC",
  }).format(date);
  return (
    <div className="relative">
      <Input {...props} type="date" value={value} className={cn(className, formatted && "peer [&:not(:focus)]:text-transparent")} />
      {formatted && <span aria-hidden className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm peer-focus:hidden">{formatted}</span>}
    </div>
  );
}
