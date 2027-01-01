/** A pulsing card that holds the place of a section still streaming in. */
export function CardSkeleton({ label, height = "h-32" }: { label: string; height?: "h-24" | "h-32" | "h-48" }) {
  return (
    <div role="status" aria-busy="true" aria-label={label} className={`${height} animate-pulse rounded-[var(--radius-lg)] border border-line bg-surface`} />
  );
}
