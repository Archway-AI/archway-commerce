import { CopyButton } from "../../components/shown-once.tsx";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { BrandMark, PRODUCT_LOCKUP } from "../../components/brand-mark.tsx";
import { consoleAutoStartPath, consoleLoginSettings, consoleSignInError, type ConsoleSignInQuery } from "../../lib/console-login.ts";
import { SessionCheckUnavailable, getPrincipal } from "../../lib/principal.ts";
import { SignInForm } from "./sign-in-form.tsx";

export const metadata: Metadata = {
  title: "Sign in",
};

export const dynamic = "force-dynamic";

const OWNER_COMMAND = 'docker compose -f docker-compose.prebuilt.yml exec -T app node scripts/gov-keys.ts create --org 00000000-0000-4000-8000-000000000001 --kind person --role owner --display "Owner"';
const SIGNOUT_INCOMPLETE = "You are signed out in this browser, but the server could not record the sign-out. Copies of this session stay valid until they expire.";
const SIGNED_OUT_NOTICE = "You have been signed out. Sign in again when you are ready.";
const GENERIC_ERROR_NOTICE = "Sign-in could not be completed. Try signing in again.";

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<ConsoleSignInQuery & { readonly switch?: string | undefined }>;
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
    // When switching store keys (?switch=1), stay on the sign-in screen so the user can enter a different key.
    if (!query.console && query.switch !== "1" && (await getPrincipal())) {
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

  if (!authenticated && !notice && query.switch !== "1") {
    const autoStart = consoleAutoStartPath(query, consoleLogin);
    if (autoStart) redirect(autoStart);
  }

  const consoleNotice = consoleLogin ? consoleSignInError(query.console, consoleLogin.config.issuer) : null;
  const hasGenericError = Boolean(query.error) && !consoleNotice;

  return (
    <main className="flex min-h-screen items-center justify-center bg-bg px-4 py-12">
      <div className="w-full max-w-md rounded-[var(--radius-lg)] border border-line bg-surface p-6 shadow-sm sm:p-8">
        <div className="mb-6 flex items-center gap-2.5 text-fg">
          <BrandMark className="size-6 shrink-0" />
          <span className="text-sm font-semibold tracking-tight">{PRODUCT_LOCKUP}</span>
        </div>

        <h1 className="text-2xl font-semibold tracking-tight text-fg">Sign in to Commerce Admin</h1>

        {notice && (
          <div role="status" className={`banner ${notice.tone === "info" ? "banner-info" : "banner-warn"} mt-5`}>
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
            {consoleNotice && (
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

            {/* After a refusal this button would open whichever store Console has current, not the one asked for. */}
            {consoleLogin && consoleNotice?.code !== "store_refused" && (
              <div className="mt-5">
                <a
                  href="/api/auth/console/start"
                  className="inline-flex min-h-9 w-full items-center justify-center rounded-[var(--radius-sm)] bg-primary px-4 py-1.5 text-sm font-medium text-on-primary transition-colors hover:bg-primary-hover"
                >
                  Sign in with Console
                </a>
              </div>
            )}
          </>
        )}

        {consoleLogin ? (
          <div className="my-6 flex items-center gap-3 text-xs text-muted" aria-hidden="true">
            <span className="h-px flex-1 bg-line" />
            <span>Or sign in with a staff key</span>
            <span className="h-px flex-1 bg-line" />
          </div>
        ) : (
          <p className="mt-1.5 text-sm text-muted">
            Enter an org-scoped staff, owner, or agent key. Keys never leave the server.
          </p>
        )}

        <div className={consoleLogin ? "" : "mt-6"}>
          <SignInForm secondary={Boolean(consoleLogin)} />
        </div>

        {!consoleLogin && (
          <details
            data-testid="first-boot-key-help"
            className="mt-5 rounded-[var(--radius-md)] border border-line bg-surface-subtle p-3 text-xs text-muted"
          >
            <summary className="cursor-pointer font-medium text-fg">
              Need an owner key? Mint one on your host
            </summary>
            <p className="mt-2">
              Run this command on your Docker host to create an initial owner key:
            </p>
            <pre className="mt-2 overflow-x-auto rounded-[var(--radius-sm)] border border-line bg-surface p-2 font-mono text-[11px] text-fg">
              <code>{OWNER_COMMAND}</code>
            </pre>
            <p className="mt-2">
              Using the source Compose stack? Replace <code>-f docker-compose.prebuilt.yml</code> with <code>-f docker-compose.yml</code>, or swap in your own org UUID.
            </p>
            <CopyButton value={OWNER_COMMAND} label="Copy command" />
          </details>
        )}
      </div>
    </main>
  );
}
