export default function Loading() {
  return (
    <div aria-busy="true" aria-live="polite" className="space-y-4">
      <div className="h-8 w-48 animate-pulse rounded-[var(--radius-md)] bg-surface-strong" />
      <div className="h-44 animate-pulse rounded-[var(--radius-lg)] border border-line bg-surface" />
      <div className="h-44 animate-pulse rounded-[var(--radius-lg)] border border-line bg-surface" />
    </div>
  );
}
