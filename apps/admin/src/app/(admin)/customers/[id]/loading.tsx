export default function Loading() {
  return (
    <div aria-busy="true" aria-live="polite" className="mx-auto w-full max-w-[1000px] space-y-4">
      <div className="h-8 w-48 animate-pulse rounded-[var(--radius-md)] bg-surface-strong" />
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="space-y-4 lg:col-span-2">
          <div className="h-24 animate-pulse rounded-[var(--radius-lg)] border border-line bg-surface" />
          <div className="h-40 animate-pulse rounded-[var(--radius-lg)] border border-line bg-surface" />
        </div>
        <div className="space-y-4">
          <div className="h-36 animate-pulse rounded-[var(--radius-lg)] border border-line bg-surface" />
          <div className="h-36 animate-pulse rounded-[var(--radius-lg)] border border-line bg-surface" />
        </div>
      </div>
    </div>
  );
}
