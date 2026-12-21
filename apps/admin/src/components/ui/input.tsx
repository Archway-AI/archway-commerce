import * as React from "react";
import { cn } from "../../lib/cn.ts";

export function Input({ className, type = "text", ...props }: React.ComponentProps<"input">) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        "flex h-8 w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1 text-[13px] text-fg placeholder:text-dim transition-colors outline-none focus-visible:border-fg focus-visible:ring-2 focus-visible:ring-focus/25 disabled:cursor-not-allowed disabled:opacity-50",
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
        "flex min-h-[72px] w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-[13px] text-fg placeholder:text-dim transition-colors outline-none focus-visible:border-fg focus-visible:ring-2 focus-visible:ring-focus/25 disabled:cursor-not-allowed disabled:opacity-50",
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
