// Inventory screens share these @archwayai/ui and Tailwind classes.
export const btn = {
  primary:
    "inline-flex items-center justify-center gap-1.5 rounded-[var(--radius-sm)] bg-primary px-3 min-h-8 max-sm:min-h-11 py-1 text-[13px] font-medium text-on-primary hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-50",
  secondary:
    "inline-flex items-center justify-center gap-1.5 rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 min-h-8 max-sm:min-h-11 py-1 text-[13px] font-medium text-fg hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50",
  plain:
    "inline-flex items-center justify-center gap-1.5 rounded-[var(--radius-sm)] px-2 py-1 text-[13px] font-medium text-fg hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50",
  danger:
    "inline-flex items-center justify-center gap-1.5 rounded-[var(--radius-sm)] border border-danger/40 bg-surface px-3 min-h-8 max-sm:min-h-11 py-1 text-[13px] font-medium text-danger hover:bg-danger/10 disabled:cursor-not-allowed disabled:opacity-50",
} as const;

export const input =
  "w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg placeholder:text-dim disabled:opacity-60";

export const label = "mb-1.5 block text-[13px] font-medium text-fg";

export const card = "rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)]";
