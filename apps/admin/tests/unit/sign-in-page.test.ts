import { randomBytes } from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  redirect: vi.fn(),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("../../src/lib/principal.ts", () => ({
  SessionCheckUnavailable: class SessionCheckUnavailable extends Error {
    constructor() { super("Could not verify your session right now."); }
  },
  getPrincipal: vi.fn(async () => null),
}));

import { redirect } from "next/navigation";
import SignInPage from "../../src/app/sign-in/page.tsx";
import { getPrincipal } from "../../src/lib/principal.ts";

const ISSUER = "https://console.example.test";
const ADMIN = "https://admin.example.test";

function enableConsole() {
  vi.stubEnv("CONSOLE_OIDC_ENABLED", "true");
  vi.stubEnv("CONSOLE_OIDC_ISSUER", ISSUER);
  vi.stubEnv("CONSOLE_OIDC_AUDIENCE", "commerce");
  vi.stubEnv("CONSOLE_OIDC_CLIENT_ID", "client-1");
  vi.stubEnv("CONSOLE_OIDC_REDIRECT_URI", `${ADMIN}/api/auth/console/callback`);
  vi.stubEnv("ADMIN_SESSION_SECRET", randomBytes(32).toString("hex"));
}

beforeEach(() => {
  vi.unstubAllEnvs();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("SignInPage Console handoff & error UX", () => {
  it("auto-starts Console OIDC passthrough when enabled and unauthenticated without pause params", async () => {
    enableConsole();
    vi.mocked(getPrincipal).mockResolvedValue(null);
    vi.mocked(redirect).mockClear();

    await SignInPage({ searchParams: Promise.resolve({}) });
    expect(redirect).toHaveBeenCalledWith("/api/auth/console/start");

    vi.mocked(redirect).mockClear();
    await SignInPage({ searchParams: Promise.resolve({ returnTo: "/orders?status=open" }) });
    expect(redirect).toHaveBeenCalledWith("/api/auth/console/start?returnTo=%2Forders%3Fstatus%3Dopen");

    // Unsafe returnTo falls back cleanly to /api/auth/console/start without reflecting it.
    vi.mocked(redirect).mockClear();
    await SignInPage({ searchParams: Promise.resolve({ returnTo: "//evil.example/steal" }) });
    expect(redirect).toHaveBeenCalledWith("/api/auth/console/start");
  });

  it("pauses on the button screen after explicit sign-out (?signed_out=1) or incomplete sign-out so logout never loops", async () => {
    enableConsole();
    vi.mocked(getPrincipal).mockResolvedValue(null);
    vi.mocked(redirect).mockClear();

    const signedOutHtml = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ signed_out: "1" }) }));
    expect(redirect).not.toHaveBeenCalled();
    expect(signedOutHtml).toContain("You have been signed out");
    expect(signedOutHtml).toContain('href="/api/auth/console/start"');
    expect(signedOutHtml).toContain("Sign in with Console");

    const incompleteHtml = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ signout: "incomplete" }) }));
    expect(redirect).not.toHaveBeenCalled();
    expect(incompleteHtml).toContain("server could not record the sign-out");
    expect(incompleteHtml).toContain('href="/api/auth/console/start"');
  });

  it("pauses on the button screen on ?error=... without reflecting untrusted error text or looping", async () => {
    enableConsole();
    vi.mocked(getPrincipal).mockResolvedValue(null);
    vi.mocked(redirect).mockClear();

    const html = renderToStaticMarkup(
      await SignInPage({ searchParams: Promise.resolve({ error: "<script>alert(1)</script>" }) }),
    );
    expect(redirect).not.toHaveBeenCalled();
    expect(html).toContain('data-testid="sign-in-error-banner"');
    expect(html).toContain("Sign-in could not be completed");
    expect(html).not.toContain("<script>");
    expect(html).toContain('href="/api/auth/console/start"');
  });

  it("pauses on the button screen on ?session=unconfirmed instead of auto-redirecting", async () => {
    enableConsole();
    vi.mocked(getPrincipal).mockResolvedValue(null);
    vi.mocked(redirect).mockClear();

    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ session: "unconfirmed" }) }));
    expect(redirect).not.toHaveBeenCalled();
    expect(html).toContain('href="/api/auth/console/start"');
  });

  it("renders a styled Archway store-selection panel pointing strictly to the configured issuer when console=store_required", async () => {
    enableConsole();
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ console: "store_required" }) }));
    expect(html).toContain('data-testid="console-store-required"');
    expect(html).toContain("Choose a store to continue");
    expect(html).toContain(`href="${ISSUER}/stores?app=commerce-admin"`);
    expect(html).toContain("Select a store in Console");
    expect(html).toContain('href="/api/auth/console/start"');
    expect(html).toContain("Try Console sign-in again");
    expect(html).toContain("bg-primary");
  });

  it("says why a store did not open to a person who is still signed in for another one", async () => {
    enableConsole();
    vi.mocked(getPrincipal).mockResolvedValue({ id: "person", name: "Sam", kind: "person", role: "staff", orgId: "shop", orgName: "Shop", currency: "EUR" });
    vi.mocked(redirect).mockClear();
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ console: "store_refused" }) }));
    expect(html).toContain("Console did not open this store");
    expect(html).toContain("Choose another store in Console");
    expect(html).not.toContain('href="/api/auth/console/start"');
    expect(redirect).not.toHaveBeenCalled();
    await SignInPage({ searchParams: Promise.resolve({}) });
    expect(redirect).toHaveBeenCalledWith("/");
    vi.mocked(getPrincipal).mockResolvedValue(null);
  });

  it("renders styled Archway banners for every allowlisted Console callback error code", async () => {
    enableConsole();
    for (const [code, snippet] of [
      ["store_refused", "Choose another store in Console"],
      ["cancelled", "Console sign-in was cancelled"],
      ["expired", "expired"],
      ["role_required", "owner or admin"],
      ["store_unbound", "Manage stores in Console"],
      ["rate_limited", "Too many"],
      ["unavailable", "unavailable"],
      ["failed", "could not be completed"],
    ] as const) {
      const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ console: code }) }));
      expect(html).toContain('data-testid="console-signin-banner"');
      expect(html.toLowerCase()).toContain(snippet.toLowerCase());
      if (code === "store_unbound") {
        expect(html).toContain(`href="${ISSUER}/stores?app=commerce-admin"`);
      }
    }
  });

  it("ignores unknown or hostile ?console= values without reflecting them", async () => {
    enableConsole();
    const hostile = "https://evil.example/<script>alert(1)</script>";
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ console: hostile }) }));
    expect(html).not.toContain("evil.example");
    expect(html).not.toContain("alert(1)");
    expect(html).not.toContain('data-testid="console-signin-banner"');
    expect(html).not.toContain('data-testid="console-store-required"');
    expect(html).toContain('href="/api/auth/console/start"');
  });

  it("ignores ?console=store_required and hides Console UI when Console OIDC is disabled", async () => {
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
    vi.mocked(redirect).mockClear();
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ console: "store_required" }) }));
    expect(redirect).not.toHaveBeenCalled();
    expect(html).not.toContain('data-testid="console-store-required"');
    expect(html).not.toContain("/api/auth/console/start");
    expect(html).not.toContain("/stores?app=commerce-admin");
    expect(html).toContain("Sign in to Commerce Admin");

    const plainHtml = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({}) }));
    expect(redirect).not.toHaveBeenCalled();
    expect(plainHtml).toContain("Sign in to Commerce Admin");
  });

  it("does not throw if Console OIDC env vars are misconfigured, keeping staff-key sign-in usable", async () => {
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "true");
    vi.stubEnv("CONSOLE_OIDC_ISSUER", "not-a-url");
    vi.mocked(redirect).mockClear();
    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ console: "store_required" }) }));
    expect(redirect).not.toHaveBeenCalled();
    expect(html).toContain("Sign in to Commerce Admin");
    expect(html).not.toContain('data-testid="console-store-required"');
  });

  it("allows an authenticated user to switch store keys via ?switch=1 without redirecting to /", async () => {
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
    vi.mocked(getPrincipal).mockResolvedValue({
      id: "person",
      name: "Sam",
      kind: "person",
      role: "staff",
      orgId: "shop",
      orgName: "Shop",
      currency: "USD",
    });
    vi.mocked(redirect).mockClear();

    const html = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ switch: "1" }) }));
    expect(redirect).not.toHaveBeenCalled();
    expect(html).toContain("Sign in to Commerce Admin");

    // Even when Console OIDC is enabled, ?switch=1 stays on the form instead of looping.
    enableConsole();
    vi.mocked(redirect).mockClear();
    const consoleSwitchHtml = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ switch: "1" }) }));
    expect(redirect).not.toHaveBeenCalled();
    expect(consoleSwitchHtml).toContain("Sign in to Commerce Admin");
    vi.mocked(getPrincipal).mockResolvedValue(null);
  });

  it("shows collapsible first-boot owner-key guidance in standalone mode and hides it in Console mode", async () => {
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
    vi.mocked(getPrincipal).mockResolvedValue(null);
    const standaloneHtml = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({}) }));
    expect(standaloneHtml).toContain('data-testid="first-boot-key-help"');
    expect(standaloneHtml).toContain("docker compose -f docker-compose.prebuilt.yml exec -T app node scripts/gov-keys.ts create --org 00000000-0000-4000-8000-000000000001 --kind person --role owner --display &quot;Owner&quot;");
    expect(standaloneHtml).toContain("-f docker-compose.yml");

    enableConsole();
    const consoleHtml = renderToStaticMarkup(await SignInPage({ searchParams: Promise.resolve({ signed_out: "1" }) }));
    expect(consoleHtml).not.toContain('data-testid="first-boot-key-help"');
  });
});
