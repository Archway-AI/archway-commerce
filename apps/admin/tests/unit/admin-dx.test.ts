import { createElement, isValidElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeyManager, MCP_API_URL_PLACEHOLDER, MintedKey, mcpClientConfig } from "../../src/app/(admin)/keys/key-manager.tsx";
import { paymentProviderLabel } from "../../src/app/(admin)/orders/[id]/payment-provider.ts";
import { ProductEditor } from "../../src/app/(admin)/products/product-editor.tsx";
import { PaymentProviderPanel, type PaymentProviderStatus } from "../../src/app/(admin)/settings/archway/[page]/payment-provider-panel.tsx";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";
import { buildSetupGuide } from "../../src/lib/setup-guide.ts";
import type { Principal } from "../../src/lib/session.ts";

const { engineRead, sessionMock } = vi.hoisted(() => ({ engineRead: vi.fn(), sessionMock: vi.fn() }));

vi.mock("next/navigation", () => ({
  usePathname: () => "/keys",
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error("notFound");
  },
}));
vi.mock("../../src/lib/engine.ts", () => ({ engineBaseUrl: () => "http://engine.internal:4318", engineOrgFetch: engineRead }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: sessionMock, routeSession: sessionMock }));

const ArchwaySettingsPage = (await import("../../src/app/(admin)/settings/archway/[page]/page.tsx")).default;
const KeysPage = (await import("../../src/app/(admin)/keys/page.tsx")).default;
const PlanPage = (await import("../../src/app/(admin)/settings/plan/page.tsx")).default;
const PartnerBillingPage = (await import("../../src/app/(admin)/settings/partner-billing/page.tsx")).default;

const ORG_ID = "00000000-0000-4000-8000-0000000000e6";
const AGENT_KEY = `cmk_${"e".repeat(43)}`;
const OWNER: Principal = {
  id: "owner-1",
  name: "Olive Owner",
  kind: "person",
  role: "owner",
  orgId: ORG_ID,
  orgName: "Fieldwork Goods",
  currency: "USD",
  timezone: "UTC",
};

const apiAccessView = {
  id: "api-access",
  group: "platform",
  title: "API and MCP access",
  hint: "API keys, MCP servers and signing keys",
  href: "/settings/archway/api-access",
  settings: {},
  secrets: {},
  destinations: {},
  destinationFields: {},
  sections: [],
  status: {
    endpoints: {
      adminApi: "https://shop.example.com/admin/v1",
      adminGraphql: "https://shop.example.com/admin/api/2026-10/graphql.json",
      customerAccountMcp: "https://shop.example.com/customer/api/mcp",
      ucpMcp: null,
    },
  },
};

beforeEach(() => {
  engineRead.mockReset();
  sessionMock.mockResolvedValue({ key: "k", sid: "sid-1", principal: OWNER });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("API and agent keys", () => {
  it("shows a minted agent key once with a copy button and a prefilled MCP config", () => {
    const out = html(createElement(MintedKey, {
      secret: { display: "Night shift", key: AGENT_KEY, kind: "agent" },
      orgId: ORG_ID,
      apiUrl: "https://shop.example.com",
    }));
    expect(out).toContain('data-testid="shown-once"');
    expect(out).toMatch(new RegExp(`data-testid="minted-key"[^>]*>${AGENT_KEY}</code>`));
    expect(out).toContain('aria-label="Copy key to clipboard"');
    expect(out).toContain("It is shown once");
    expect(out).toContain('aria-label="Copy config to clipboard"');

    const config = JSON.parse(mcpClientConfig({ apiUrl: "https://shop.example.com", orgId: ORG_ID, agentKey: AGENT_KEY })) as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    const server = config.mcpServers["archway-commerce"]!;
    expect(server.args.slice(-2)).toEqual(["--toolsets", "core"]);
    expect(server.env).toEqual({ ARCHWAY_API_URL: "https://shop.example.com", ARCHWAY_ORG_ID: ORG_ID, ARCHWAY_AGENT_KEY: AGENT_KEY });
    expect(out).toContain(ORG_ID);
    expect(out).toContain("claude_desktop_config.json");
    expect(out).toContain(".cursor/mcp.json");
  });

  it("uses a placeholder engine URL rather than the admin's internal engine address", () => {
    const out = html(createElement(MintedKey, { secret: { display: "Bot", key: AGENT_KEY, kind: "agent" }, orgId: ORG_ID, apiUrl: null }));
    expect(out).toContain(MCP_API_URL_PLACEHOLDER);
    expect(out).not.toContain("engine.internal");
    expect(out).toContain("Replace ARCHWAY_API_URL");
  });

  it("shows no MCP config for a person key", () => {
    const out = html(createElement(MintedKey, { secret: { display: "Sam", key: AGENT_KEY, kind: "person" }, orgId: ORG_ID, apiUrl: null }));
    expect(out).toContain('data-testid="shown-once"');
    expect(out).not.toContain('data-testid="mcp-setup"');
  });

  it("renders the key list with no secret, no h1 and no menu of its own", () => {
    const out = html(createElement(TooltipProvider, null, createElement(KeyManager, {
      keys: [],
      currentPrincipalId: OWNER.id,
      orgId: ORG_ID,
      apiUrl: "https://shop.example.com",
    })));
    expect(out).not.toMatch(/<h1\b/);
    expect(out).not.toMatch(/role="menu"/);
    expect(out).not.toContain("cmk_");
    expect(out).not.toContain('data-testid="mcp-config"');
  });

  it("passes the shop's org and its public engine origin to the key manager", async () => {
    engineRead.mockImplementation(async (_session: unknown, path: string) => {
      if (path === "/settings-pages/api-access") return { ok: true, status: 200, data: apiAccessView };
      if (path.startsWith("/keys")) return { ok: true, status: 200, data: { keys: [] } };
      return { ok: false, status: 404, error: "not found" };
    });
    const el = await KeysPage();
    expect(isValidElement(el)).toBe(true);
    expect((el as { props: { orgId: string; apiUrl: string | null } }).props).toMatchObject({ orgId: ORG_ID, apiUrl: "https://shop.example.com" });
  });
});

describe("/settings/archway/api-access", () => {
  it("shows the organization ID and every known endpoint with a copy button", async () => {
    engineRead.mockImplementation(async (_session: unknown, path: string) => {
      if (path === "/settings-pages/api-access") return { ok: true, status: 200, data: apiAccessView };
      if (path === "/storefront-token") return { ok: true, status: 200, data: { configured: false, endpointUrl: null, apiVersion: "2026-10" } };
      return { ok: false, status: 404, error: "not found" };
    });
    const out = html(await ArchwaySettingsPage({ params: Promise.resolve({ page: "api-access" }) }));
    expect(out).toContain("Organization ID");
    expect(out).toMatch(new RegExp(`<code[^>]*>${ORG_ID}</code><button[^>]*aria-label="Copy ID to clipboard"`));
    for (const url of ["https://shop.example.com/admin/v1", "https://shop.example.com/admin/api/2026-10/graphql.json", "https://shop.example.com/customer/api/mcp"]) {
      expect(out).toMatch(new RegExp(`<code[^>]*>${url.replace(/[.?/]/g, "\\$&")}</code><button[^>]*aria-label="Copy URL to clipboard"`));
    }
    expect(out.match(/aria-label="Copy URL to clipboard"/g)).toHaveLength(3);
    expect(out).toContain("Set the engine public URL in");
    expect(out).not.toMatch(/<h1\b/);
  });
});

describe("payment provider webhooks", () => {
  const ready = { configured: true, usable: true, mode: "test" as const, problems: [] };
  const status: PaymentProviderStatus = {
    experimentalAdaptersEnabled: true,
    routing: { primary: "stripe", wallet: "none" },
    livePaymentsAllowed: false,
    landedCostProvider: "none",
    fraudProvider: "none",
    providers: { paypal: ready, zonos: ready, signifyd: ready, nofraud: ready, stripe: ready, braintree: ready, adyen: ready, nmi: ready, authorizenet: ready },
    webhooks: {
      stripe: "https://store.example/webhooks/stripe/org",
      paypal: "https://store.example/webhooks/paypal/org",
      braintree: "https://store.example/webhooks/payments/braintree/org",
      adyen: null, nmi: null, authorizenet: null, signifyd: null, nofraud: null,
    },
    tax: { ...ready, provider: "built_in_rates" },
    taxProviders: { avalara: ready, anrok: ready },
  };

  it("renders each webhook URL with a copy button", () => {
    const out = html(createElement(PaymentProviderPanel, { status }));
    for (const url of Object.values(status.webhooks).filter((u): u is string => u !== null)) {
      expect(out).toMatch(new RegExp(`${url.replace(/[.?/]/g, "\\$&")}</code><button[^>]*aria-label="Copy URL to clipboard"`));
    }
    expect(out.match(/aria-label="Copy URL to clipboard"/g)).toHaveLength(3);
  });
});

describe("order timeline payment providers", () => {
  it.each([
    ["stripe", "Stripe"],
    ["paypal", "PayPal"],
    ["braintree", "Braintree"],
    ["store_credit", "Store credit"],
    ["gift_card", "Gift card"],
  ])("labels %s as %s", (provider, label) => {
    expect(paymentProviderLabel(provider)).toBe(label);
  });

  it("leaves an unknown or missing provider unlabelled", () => {
    expect(paymentProviderLabel("mystery_gateway")).toBeNull();
    expect(paymentProviderLabel(undefined)).toBeNull();
  });
});

describe("setup guide and app links", () => {
  it("gives an owner quick links to the Storefront API token and API and MCP keys", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 0, payments: null });
    expect(guide.optional).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "storefront-token", href: "/settings/archway/api-access" }),
      expect.objectContaining({ id: "api-keys", href: "/keys" }),
    ]));
  });

  it("keeps the owner-only key links from staff", () => {
    const guide = buildSetupGuide({ role: "staff", activeProductsCount: 0, payments: null });
    expect(guide.optional.map((o) => o.href)).not.toContain("/keys");
    expect(guide.optional.map((o) => o.href)).not.toContain("/settings/archway/api-access");
  });

  const win = { orders: { count: 1, gmvMinorByCurrency: { USD: "100" } }, outbox: { events: 1, delivered: 1 }, webhooks: { deliveries: 1 }, apps: { installed: 1, platform: 1 } };
  const billing = (platformApps: { id: string; title: string; handle: string; installedAt: string }[]) => ({
    usage: { window: { from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z" }, last30Days: win, allTime: win },
    shipping: { account: null, labels: { labelCount: 0, voidedCount: 0, carrierCostMinor: {}, platformFeeMinor: {}, billedMinor: {} } },
    platformApps,
  });

  it.each([
    ["Plan", PlanPage, []],
    ["Partner billing with apps", PartnerBillingPage, [{ id: "a1", title: "Loyalty Plus", handle: "loyalty-plus", installedAt: "2026-10-01T00:00:00Z" }]],
    ["Partner billing without apps", PartnerBillingPage, []],
  ] as const)("%s links straight to /settings/apps", async (_name, page, apps) => {
    vi.stubEnv("ARCHWAY_PLATFORM_MODE", "1");
    engineRead.mockResolvedValue({ ok: true, status: 200, data: billing([...apps]) });
    const out = html(await page());
    expect(out).toContain('href="/settings/apps"');
    expect(out).not.toContain('href="/apps"');
  });
});

describe("rich text editor", () => {
  it("server-renders a height-matched placeholder and leaves TipTap to the client", () => {
    const out = html(createElement(TooltipProvider, null, createElement(ProductEditor, {
      mode: "edit",
      currency: "USD",
      categories: [],
      initialVariants: [],
      initial: { id: "p1", title: "Tee", handle: "tee", status: "active", version: 1, descriptionHtml: "<p>Soft</p>" } as never,
    })));
    expect(out).toContain('data-testid="rich-text-skeleton"');
    expect(out).toContain("min-h-[150px]");
    expect(out).not.toContain('data-testid="rich-text-content"');
    expect(out).not.toContain('role="toolbar"');
  });
});
