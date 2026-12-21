export default function Loading() {
  return (
    <div aria-busy="true" aria-live="polite" data-testid="finance-skeleton" className="space-y-3">
      <div className="h-6 w-32 animate-pulse rounded-[var(--radius-md)] bg-surface-strong" />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => <div key={i} className="h-24 animate-pulse rounded-[var(--radius-lg)] bg-surface-strong" />)}
      </div>
      <div className="h-48 animate-pulse rounded-[var(--radius-lg)] bg-surface-strong" />
    </div>
  );
}
