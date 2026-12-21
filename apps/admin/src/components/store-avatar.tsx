import { initialsOf } from "@archwayai/ui/helpers";

export function StoreAvatar({ name }: { name: string }) {
  return (
    <span aria-hidden="true" className="inline-flex size-8 shrink-0 items-center justify-center rounded-[var(--radius-md)] bg-surface-strong text-xs font-semibold text-fg">
      {initialsOf(name)}
    </span>
  );
}
