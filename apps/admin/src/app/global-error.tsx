"use client";

import { BrandMark, PRODUCT_LOCKUP } from "../components/brand-mark.tsx";
import { BUTTON_PRIMARY, BUTTON_SECONDARY } from "../components/page.tsx";
import "./globals.css";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <html lang="en" data-ds-theme="archway" data-ds-surface="app" data-ds-mode="light">
      <body className="bg-bg text-fg">
        <main className="flex min-h-screen items-center justify-center px-4 py-12">
          <section
            role="alert"
            className="w-full max-w-md rounded-[var(--radius-lg)] border border-line bg-surface p-6 shadow-sm sm:p-8"
          >
            <div className="mb-5 flex items-center gap-2.5 text-fg">
              <BrandMark className="size-6 shrink-0" />
              <span className="text-sm font-semibold tracking-tight">{PRODUCT_LOCKUP}</span>
            </div>
            <h1 className="text-xl font-semibold tracking-tight text-fg">Something went wrong</h1>
            <p className="mt-2 text-sm text-muted">
              An unexpected error interrupted Commerce Admin. Try again, or return to the home screen.
            </p>
            {error.digest && (
              <p className="mt-3 font-mono text-xs text-muted" data-testid="error-digest">
                Error reference: {error.digest}
              </p>
            )}
            <div className="mt-6 flex flex-wrap items-center gap-2">
              <button type="button" onClick={reset} className={BUTTON_PRIMARY}>
                Try again
              </button>
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
              <a href="/" className={BUTTON_SECONDARY}>
                Back to Home
              </a>
            </div>
          </section>
        </main>
      </body>
    </html>
  );
}
