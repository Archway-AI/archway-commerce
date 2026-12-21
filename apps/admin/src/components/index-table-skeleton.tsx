/** Pulsing placeholders for tabs, filters and rows while a list loads. */
export function IndexTableSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div aria-busy="true" aria-live="polite" data-testid="index-skeleton" className="space-y-3">
      <div className="h-8 w-56 animate-pulse rounded-[var(--radius-md)] bg-surface-strong" />
      <div className="rounded-[var(--radius-lg)] border border-line bg-surface">
        <div className="flex gap-2 border-b border-line p-3">
          <div className="h-8 w-16 animate-pulse rounded-[var(--radius-md)] bg-surface-strong" />
          <div className="h-8 w-24 animate-pulse rounded-[var(--radius-md)] bg-surface-strong" />
        </div>
        <div className="border-b border-line p-3">
          <div className="h-8 w-full animate-pulse rounded-[var(--radius-md)] bg-surface-strong" />
        </div>
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex items-center gap-4 border-b border-line px-4 py-3 last:border-b-0">
            <div className="size-4 animate-pulse rounded bg-surface-strong" />
            <div className="h-4 w-24 animate-pulse rounded bg-surface-strong" />
            <div className="h-4 w-40 animate-pulse rounded bg-surface-strong" />
            <div className="ml-auto h-4 w-20 animate-pulse rounded bg-surface-strong" />
          </div>
        ))}
      </div>
    </div>
  );
}
