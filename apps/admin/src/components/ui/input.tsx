import * as React from "react";
import { cn } from "../../lib/cn.ts";

export function Input({ className, type = "text", ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "flex h-9 max-sm:min-h-11 w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1 text-sm leading-5 font-normal text-fg placeholder:text-dim aria-invalid:border-danger transition-colors outline-none focus-visible:border-fg focus-visible:ring-2 focus-visible:ring-focus/25 disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

export function Textarea({ className, ...props }: React.ComponentProps<"textarea">) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        "flex min-h-[72px] w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm leading-5 font-normal text-fg placeholder:text-dim aria-invalid:border-danger transition-colors outline-none focus-visible:border-fg focus-visible:ring-2 focus-visible:ring-focus/25 disabled:cursor-not-allowed disabled:opacity-50",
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
      className={cn("mb-1.5 block text-[13px] leading-[18px] font-medium text-fg", className)}
      {...props}
    />
  );
}
