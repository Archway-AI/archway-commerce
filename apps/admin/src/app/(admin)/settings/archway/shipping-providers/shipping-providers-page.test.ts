// Server render of Settings > Archway Commerce > Shipping providers with a fake engine: configured and not, read-only, never showing a secret.
import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { read, session } = vi.hoisted(() => ({ read: vi.fn(), session: vi.fn() }));
vi.mock("../../shipping/shipping-page.tsx", () => ({
  ShippingAndDelivery: ({ providers }: { providers: unknown }) => providers,
}));
vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("../../../../../lib/engine.ts", () => ({ engineOrgFetch: read }));
vi.mock("../../../../../lib/principal.ts", () => ({ requireServerSession: session }));

const { default: ShippingProvidersPage } = await import("./page.tsx");
const { ProvidersCard } = await import("./providers-card.tsx");
const { providersViewFrom } = await import("./providers-model.ts");

const ORG = "0190f5a2-1111-7222-8333-944455556666";
const configured = {
  id: "shipping-providers",
  settings: { "shipping.trackingProvider": "shipengine", "shipping.shipbobChannelId": "777", "shipping.shipbobShippingMethod": "Express", "shipping.shipbobToken": "sk_LEAKED_VALUE" },
  secrets: { "shipping.shipengineApiKey": true, "shipping.shipengineWebhookSecret": false, "shipping.shipbobToken": true, "shipping.shipstationWebhookToken": true },
  ignored: { "shipping.shipstationApiSecret": "unreadable" },
};
const API_ACCESS = { status: { endpoints: { adminApi: "https://engine.example.com/admin/v1" } } };

function engine(answers: Record<string, unknown>) {
  read.mockImplementation(async (_s: unknown, path: string) => {
    const a = answers[path];
    if (typeof a === "number") return { ok: false, status: a, error: "refused" };
    return a !== undefined ? { ok: true, status: 200, data: a, pendingApproval: null } : { ok: false, status: 404, error: `no ${path}` };
  });
}

beforeEach(() => {
  read.mockReset();
  session.mockResolvedValue({ key: "k", sid: "s", exp: 0, principal: { role: "owner", orgId: ORG } });
});

describe("shipping providers page", () => {
  it("shows configured and unconfigured credentials as badges, with copy-ready webhook URLs and no secret", async () => {
    engine({ "/settings-pages/shipping-providers": configured, "/settings-pages/api-access": API_ACCESS });
    const out = html(await ShippingProvidersPage());
    expect(out).toContain("Configured");
    expect(out).toContain("Not set");
    expect(out).toContain("Not in use: unreadable");
    expect(out).toContain('aria-label="Replace api key"');
    expect(out).toContain('aria-label="Add webhook signing secret"');
    expect(out).toContain(`https://engine.example.com/webhooks/shipping/shipengine/${ORG}`);
    expect(out).toContain(`https://engine.example.com/webhooks/shipping/shipbob/${ORG}`);
    expect(out).toContain(`https://engine.example.com/webhooks/shipping/shipstation/${ORG}`);
    expect(out).not.toContain("/webhooks/shipping/easypost/");
    expect(out).toContain("Copy URL");
    expect(out).toContain('value="777"');
    expect(out).toContain('value="Express"');
    expect(out).toContain("neither is accepted in place of the other");
    expect(out).not.toContain("sk_LEAKED_VALUE");
    // No password box is open until Replace or Add is chosen, so nothing is ever prefilled.
    expect(out).not.toContain('type="password"');
  });

  it("shows the bare path, and where to set the public URL, when the engine has none", async () => {
    engine({ "/settings-pages/shipping-providers": { ...configured, settings: { "shipping.trackingProvider": "easypost" } }, "/settings-pages/api-access": { status: { endpoints: { adminApi: null } } } });
    const out = html(await ShippingProvidersPage());
    expect(out).toContain(`>/webhooks/shipping/easypost/${ORG}<`);
    expect(out).toContain("Hosting and URLs");
    expect(out).not.toContain("Copy URL");
  });

  it("warns on a plain http public URL that is not this machine, and not on https or localhost", async () => {
    const at = (adminApi: string) => engine({ "/settings-pages/shipping-providers": configured, "/settings-pages/api-access": { status: { endpoints: { adminApi } } } });
    at("http://engine.example.com/admin/v1");
    expect(html(await ShippingProvidersPage())).toContain("Configure HTTPS for the engine public URL before using ?token= webhooks in production");
    at("http://localhost:4713/admin/v1");
    expect(html(await ShippingProvidersPage())).not.toContain("data-insecure-origin");
    at("https://engine.example.com/admin/v1");
    expect(html(await ShippingProvidersPage())).not.toContain("data-insecure-origin");
  });

  it("leaves out the webhook URLs when the session names no org", async () => {
    session.mockResolvedValue({ key: "k", sid: "s", exp: 0, principal: { role: "owner", orgId: "" } });
    engine({ "/settings-pages/shipping-providers": configured, "/settings-pages/api-access": { status: { endpoints: { adminApi: "https://engine.example.com/admin/v1" } } } });
    const out = html(await ShippingProvidersPage());
    expect(out).not.toContain("/webhooks/shipping/");
    expect(out).not.toContain("Webhook URL");
  });

  it("says when the role cannot read it, or when it cannot be loaded", async () => {
    engine({ "/settings-pages/shipping-providers": 403 });
    expect(html(await ShippingProvidersPage())).toContain("Your role cannot see shipping provider settings.");
    engine({ "/settings-pages/shipping-providers": 500 });
    expect(html(await ShippingProvidersPage())).toContain("could not be loaded");
  });

  it("refuses an agent key before reading anything", async () => {
    session.mockResolvedValue({ principal: { role: "agent", orgId: ORG } });
    expect(html(await ShippingProvidersPage())).toContain("Agent credentials cannot open store settings");
    expect(read).not.toHaveBeenCalled();
  });

  it("shows read-only state without write controls", () => {
    const view = providersViewFrom(configured, ORG, "https://engine.example.com");
    const out = html(createElement(ProvidersCard, { view, canWrite: false }));
    expect(out).toContain("Only a store owner or staff member can change them");
    expect(out).toContain("Configured");
    expect(out).not.toContain("Replace");
    expect(out).not.toContain(">Add<");
    expect(out).not.toContain("<select");
    expect(out).toMatch(/<input[^>]*disabled=""[^>]*value="777"/);
  });
});

describe("shipping providers breadcrumbs", () => {
  it("names the page under Archway Commerce", async () => {
    const { breadcrumbsForPath } = await import("../../../../../lib/nav.ts");
    expect(breadcrumbsForPath("/settings/archway/shipping-providers").map((c) => c.label)).toEqual(["Home", "Settings", "Archway Commerce", "Shipping providers"]);
  });
});
