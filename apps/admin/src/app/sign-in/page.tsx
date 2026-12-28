import "./sign-in.css";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { LockKeyhole } from "lucide-react";
import { EmptyState, LonePage } from "@archwayai/ui/ui";
import { consoleAutoStartPath, consoleLoginSettings, consoleSignInError, type ConsoleSignInQuery } from "../../lib/console-login.ts";
import { SessionCheckUnavailable, getPrincipal } from "../../lib/principal.ts";
import { SignInForm } from "./sign-in-form.tsx";

export const metadata: Metadata = {
  title: "Sign in",
};

export const dynamic = "force-dynamic";

const SIGNOUT_INCOMPLETE = "You are signed out in this browser, but the server could not record the sign-out. Copies of this session stay valid until they expire.";
const SIGNED_OUT_NOTICE = "You signed out of this browser.";
const GENERIC_ERROR_NOTICE = "Sign-in could not be completed. Try signing in again.";

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<ConsoleSignInQuery>;
}) {
  const query = await searchParams;
  // When the engine cannot say whether the cookie was signed out, show the form with the reason instead of sending the visitor round again.
  let notice: { tone: "info" | "warn"; message: string } | null =
    query.session === "unconfirmed"
      ? { tone: "warn", message: new SessionCheckUnavailable().message }
      : query.signout === "incomplete"
        ? { tone: "warn", message: SIGNOUT_INCOMPLETE }
        : query.signed_out === "1"
          ? { tone: "info", message: SIGNED_OUT_NOTICE }
          : null;
  let authenticated = false;
  try {
    // After a failed sign-in for a named store, going on would open the store the person came from.
    if (!query.console && (await getPrincipal())) {
      authenticated = true;
      redirect("/");
    }
  } catch (error) {
    if (!(error instanceof SessionCheckUnavailable)) throw error;
    notice = { tone: "warn", message: error.message };
  }

  let consoleLogin: ReturnType<typeof consoleLoginSettings> = null;
  try {
    consoleLogin = consoleLoginSettings();
  } catch {
    // Startup validation reports invalid Console OIDC settings; keep standalone staff-key sign-in usable.
  }

  if (!authenticated && !notice) {
    const autoStart = consoleAutoStartPath(query, consoleLogin);
    if (autoStart) redirect(autoStart);
  }

  const consoleNotice = consoleLogin ? consoleSignInError(query.console, consoleLogin.config.issuer) : null;
  const expired = consoleNotice?.code === "expired" ? consoleNotice : null;
  const recovering = expired || query.signout === "incomplete";
  const continueLink = (
    <a
      href="/api/auth/console/start"
      className={`inline-flex min-h-10 w-full items-center justify-center rounded-[var(--radius-sm)] font-medium ${recovering
        ? "bg-primary text-[13px] text-on-primary hover:bg-primary-hover"
        : "border border-line bg-surface text-sm text-fg hover:bg-hover"}`}
    >
      Continue with Archway
    </a>
  );
  const hasGenericError = Boolean(query.error) && !consoleNotice;

  return (
    <div className="commerce-login"><LonePage>
        {consoleNotice?.code === "role_required" && consoleNotice.action ? (
          <EmptyState
            data-testid="console-signin-banner"
            role="alert"
            className="px-0 py-6"
            icon={<LockKeyhole aria-hidden />}
            title={consoleNotice.title}
            description={consoleNotice.body}
            secondaryLabel={consoleNotice.action.label}
            secondaryHref={consoleNotice.action.href}
          />
        ) : <h1 className="text-center text-2xl font-semibold tracking-tight">{notice?.tone === "info" ? "Signed out" : "Sign in to Commerce"}</h1>}

        {notice && (
          <div role="status" className={notice.tone === "info" ? "text-sm" : "banner banner-warn"}>
            {notice.message}
          </div>
        )}

        {hasGenericError && (
          <div data-testid="sign-in-error-banner" role="alert" className="banner banner-err mt-5">
            {GENERIC_ERROR_NOTICE}
          </div>
        )}

        {consoleNotice?.code === "store_required" && consoleNotice.action ? (
          <section
            data-testid="console-store-required"
            role="status"
            className="mt-5 rounded-[var(--radius-md)] border border-line bg-surface-subtle p-4"
          >
            <h2 className="text-sm font-semibold text-fg">{consoleNotice.title}</h2>
            <p className="mt-1 text-sm text-muted">{consoleNotice.body}</p>
            <div className="mt-4 flex flex-col gap-2">
              <a
                href={consoleNotice.action.href}
                className="inline-flex min-h-9 w-full items-center justify-center rounded-[var(--radius-sm)] bg-primary px-4 py-1.5 text-sm font-medium text-on-primary transition-colors hover:bg-primary-hover"
              >
                {consoleNotice.action.label}
              </a>
              <a
                href="/api/auth/console/start"
                className="inline-flex min-h-8 w-full items-center justify-center rounded-[var(--radius-sm)] border border-line-strong bg-surface px-4 py-1 text-sm font-medium text-fg transition-colors hover:bg-hover"
              >
                Try Console sign-in again
              </a>
            </div>
          </section>
        ) : (
          <>
            {consoleNotice && !expired && consoleNotice.code !== "role_required" && (
              <div
                data-testid="console-signin-banner"
                role="alert"
                className={`banner ${consoleNotice.tone === "err" ? "banner-err" : "banner-warn"} mt-5 space-y-1`}
              >
                <p className="font-medium">{consoleNotice.title}</p>
                <p>{consoleNotice.body}</p>
                {consoleNotice.action && (
                  <p className="pt-1">
                    <a
                      href={consoleNotice.action.href}
                      className="font-medium underline underline-offset-4"
                    >
                      {consoleNotice.action.label}
                    </a>
                  </p>
                )}
              </div>
            )}

            {/* After a refusal this would open the current store instead of the requested one. */}
            {consoleLogin && !expired && consoleNotice?.code !== "store_refused" && continueLink}
          </>
        )}

        {expired && <p className="text-sm text-fg">This sign-in link has expired. {expired.body}</p>}
        {expired && continueLink}
        <SignInForm signedOut={notice?.tone === "info" && !consoleLogin} expiredMessage={expired?.title} />
    </LonePage></div>
  );
}
