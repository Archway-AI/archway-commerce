import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { BrandMark, PRODUCT_LOCKUP } from "../../components/brand-mark.tsx";
import { consoleLoginSettings } from "../../lib/console-login.ts";
import { SessionCheckUnavailable, getPrincipal } from "../../lib/principal.ts";
import { SignInForm } from "./sign-in-form.tsx";

export const metadata: Metadata = {
  title: "Sign in",
};

export const dynamic = "force-dynamic";

const SIGNOUT_INCOMPLETE = "You are signed out in this browser, but the server could not record the sign-out. Copies of this session stay valid until they expire.";

export default async function SignInPage({ searchParams }: { searchParams: Promise<{ session?: string; signout?: string }> }) {
  const query = await searchParams;
  // When the engine cannot say whether the cookie was signed out, show the form with the reason instead of sending the visitor round again.
  let notice = query.session === "unconfirmed" ? new SessionCheckUnavailable().message : query.signout === "incomplete" ? SIGNOUT_INCOMPLETE : null;
  try {
    if (await getPrincipal()) redirect("/");
  } catch (error) {
    if (!(error instanceof SessionCheckUnavailable)) throw error;
    notice = error.message;
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-bg px-4 py-12">
      <div className="w-full max-w-md rounded-[var(--radius-lg)] border border-line bg-surface p-6 shadow-sm sm:p-8">
        <div className="mb-6 flex items-center gap-2.5 text-fg">
          <BrandMark className="size-6 shrink-0" />
          <span className="text-sm font-semibold tracking-tight">{PRODUCT_LOCKUP}</span>
        </div>

        <h1 className="text-2xl font-semibold tracking-tight text-fg">Sign in to Commerce Admin</h1>
        {consoleLoginSettings() && (
          <a href="/api/auth/console/start" className="my-4 inline-block text-sm font-medium text-fg underline">Sign in with Console</a>
        )}
        <p className="mt-1.5 text-sm text-muted">
          Enter an org-scoped staff, owner, or agent key. Keys never leave the server.
        </p>

        {notice && (
          <div role="status" className="banner banner-warn mt-6">
            {notice}
          </div>
        )}

        <div className="mt-6">
          <SignInForm />
        </div>
      </div>
    </main>
  );
}
