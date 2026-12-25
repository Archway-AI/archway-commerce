export default function Loading() {
  return (
    <div aria-busy="true" aria-live="polite" className="space-y-4">
      <div className="h-8 w-44 animate-pulse rounded-[var(--radius-md)] bg-surface-strong" />
      <div className="h-16 animate-pulse rounded-[var(--radius-lg)] border border-line bg-surface" />
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="h-64 animate-pulse rounded-[var(--radius-lg)] border border-line bg-surface lg:col-span-2" />
        <div className="h-64 animate-pulse rounded-[var(--radius-lg)] border border-line bg-surface" />
      </div>
      <div className="grid gap-4 lg:grid-cols-3">
        {[0, 1, 2].map((i) => (
          <div key={i} className="h-52 animate-pulse rounded-[var(--radius-lg)] border border-line bg-surface" />
        ))}
      </div>
    </div>
  );
}
