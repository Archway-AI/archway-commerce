import { initialsOf } from "@archwayai/ui/helpers";

const TRIM_PUNCTUATION = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

function cleanWords(raw: string): string {
  return raw
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(TRIM_PUNCTUATION, ""))
    .filter(Boolean)
    .join(" ");
}

/** Strips parenthetical suffixes and leading/trailing punctuation before computing store initials. */
export function storeInitials(name: string): string {
  const withoutParens = cleanWords(name.replace(/\([^)]*\)/g, " "));
  return initialsOf(withoutParens || cleanWords(name));
}

export function StoreAvatar({ name }: { name: string }) {
  return (
    <span aria-hidden="true" className="inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-surface-strong text-xs font-semibold text-fg">
      {storeInitials(name)}
    </span>
  );
}
