import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionData } from "../../src/lib/session.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }), usePathname: () => "/users" }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: vi.fn() }));

import UsersPage from "../../src/app/(admin)/users/page.tsx";
import { requireServerSession } from "../../src/lib/principal.ts";

const CONSOLE_ORIGIN = "https://console.example.test";

const BASE_SESSION: SessionData = {
  principal: {
    id: "owner-1",
    name: "Olive Owner",
    kind: "person",
    role: "owner",
    orgId: "org-1",
    orgName: "Harbor Goods",
    currency: "USD",
  },
  key: "fixture",
  exp: 1800000000,
  sid: "fixture-session-id-0001",
};

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ keys: [] })));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("Users and permissions Console organization note", () => {
  it("shows one line linking to Console for a Console-signed-in owner when Console settings provide an address", async () => {
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "true");
    vi.stubEnv("CONSOLE_OIDC_ISSUER", CONSOLE_ORIGIN);
    vi.stubEnv("CONSOLE_OIDC_AUDIENCE", "commerce");
    vi.mocked(requireServerSession).mockResolvedValue({
      ...BASE_SESSION,
      principal: { ...BASE_SESSION.principal, via: "console" },
    });

    const html = renderToStaticMarkup(await UsersPage());
    expect(html).toContain('data-testid="console-people-note"');
    expect(html).toContain(`href="${CONSOLE_ORIGIN}"`);
    expect(html).toMatch(/People in your organization are managed in.*Console/);
    expect(html).not.toMatch(/Console manages store keys/i);
  });

  it("falls back to CONSOLE_SWITCHER_URL origin when OIDC issuer is not configured", async () => {
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "true");
    vi.stubEnv("CONSOLE_OIDC_ISSUER", "");
    vi.stubEnv("CONSOLE_OIDC_AUDIENCE", "");
    vi.stubEnv("CONSOLE_SWITCHER_URL", `${CONSOLE_ORIGIN}/stores`);
    vi.mocked(requireServerSession).mockResolvedValue({
      ...BASE_SESSION,
      principal: { ...BASE_SESSION.principal, via: "console" },
    });

    const html = renderToStaticMarkup(await UsersPage());
    expect(html).toContain('data-testid="console-people-note"');
    expect(html).toContain(`href="${CONSOLE_ORIGIN}"`);
  });

  it("omits the Console line for a Console session when no Console address is configured", async () => {
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "false");
    vi.stubEnv("CONSOLE_OIDC_ISSUER", "");
    vi.stubEnv("CONSOLE_SWITCHER_URL", "");
    vi.mocked(requireServerSession).mockResolvedValue({
      ...BASE_SESSION,
      principal: { ...BASE_SESSION.principal, via: "console" },
    });

    const html = renderToStaticMarkup(await UsersPage());
    expect(html).not.toContain('data-testid="console-people-note"');
    expect(html).not.toContain("managed in");
  });

  it("omits the Console line for a person signed in with a store key even when Console is configured", async () => {
    vi.stubEnv("CONSOLE_OIDC_ENABLED", "true");
    vi.stubEnv("CONSOLE_OIDC_ISSUER", CONSOLE_ORIGIN);
    vi.stubEnv("CONSOLE_OIDC_AUDIENCE", "commerce");
    vi.mocked(requireServerSession).mockResolvedValue(BASE_SESSION);

    const html = renderToStaticMarkup(await UsersPage());
    expect(html).not.toContain('data-testid="console-people-note"');
    expect(html).not.toContain(`href="${CONSOLE_ORIGIN}"`);
  });
});
