"use client";

import Link from "next/link";
import { FramePage } from "../../components/frame-page.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../../components/page.tsx";

export default function AdminError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <>
      <FramePage title="Something went wrong" />
      <section
        role="alert"
        className="mx-auto my-8 max-w-lg rounded-[var(--radius-lg)] border border-line bg-surface p-6 text-center"
      >
        <h2 className="text-base font-semibold text-fg">Something went wrong</h2>
        <p className="mt-1.5 text-sm text-muted">
          An unexpected error interrupted this page. Try loading it again, or return to Home.
        </p>
        {error.digest && (
          <p className="mt-3 font-mono text-xs text-muted" data-testid="error-digest">
            Error reference: {error.digest}
          </p>
        )}
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          <button type="button" onClick={reset} className={BUTTON_PRIMARY}>
            Try again
          </button>
          <Link href="/" className={BUTTON_SECONDARY}>
            Back to Home
          </Link>
        </div>
      </section>
    </>
  );
}
