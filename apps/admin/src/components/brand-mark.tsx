export const PRODUCT_LOCKUP = "Archway Commerce";

export function BrandMark({ className = "size-5" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <rect
        x="2"
        y="2"
        width="20"
        height="20"
        rx="5"
        fill="currentColor"
      />
      <path
        d="M7.5 16.5V11a4.5 4.5 0 0 1 9 0v5.5"
        stroke="var(--ds-background)"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
      <circle cx="12" cy="14" r="1.5" fill="var(--ds-background)" />
    </svg>
  );
}
