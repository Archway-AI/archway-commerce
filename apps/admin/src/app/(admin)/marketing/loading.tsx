export default function Loading() {
  return (
    <div aria-busy="true" aria-live="polite" className="space-y-4">
      <div className="h-8 w-44 animate-pulse rounded-[var(--radius-md)] bg-surface-strong" />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="h-24 animate-pulse rounded-[var(--radius-lg)] border border-line bg-surface" />
        ))}
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="h-56 animate-pulse rounded-[var(--radius-lg)] border border-line bg-surface" />
        <div className="h-56 animate-pulse rounded-[var(--radius-lg)] border border-line bg-surface" />
      </div>
    </div>
  );
}
