import { createElement } from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import HomePage from "../../src/app/(admin)/page.tsx";
import { FrameSlotsProvider } from "../../src/components/frame-page.tsx";
import { HomeSetupGuide } from "../../src/components/home-setup-guide.tsx";
import { SetupGuideCard, SetupGuideCollapsedPill } from "../../src/components/setup-guide.tsx";
import { requireServerSession } from "../../src/lib/principal.ts";
import type { SessionData } from "../../src/lib/session.ts";
import {
  buildSetupGuide,
  hasSetupGuideSteps,
  paymentsLeftText,
  resolveSetupGuideMode,
  setupGuideReads,
  type SetupPaymentsSnapshot,
} from "../../src/lib/setup-guide.ts";

vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: vi.fn() }));

const stripeNotSetUp: SetupPaymentsSnapshot = {
  provider: { name: "Stripe", connected: false, mode: null, livePaymentsAllowed: false, usable: false },
};

const stripeUsable: SetupPaymentsSnapshot = {
  provider: { name: "Stripe", connected: true, mode: "live", livePaymentsAllowed: true, usable: true },
};

const stripeTestMode: SetupPaymentsSnapshot = {
  provider: { name: "Stripe", connected: true, mode: "test", livePaymentsAllowed: false, usable: true },
};

const stripeLiveBlocked: SetupPaymentsSnapshot = {
  provider: { name: "Stripe", connected: true, mode: "live", livePaymentsAllowed: false, usable: false },
};

const makeSession = (role: "owner" | "staff" | "agent", scopes?: string[]): SessionData => ({
  principal: {
    id: `${role}-1`,
    name: `Store ${role}`,
    kind: role === "agent" ? "agent" : "person",
    role,
    orgId: "org-1",
    orgName: "Harbor Goods",
    currency: "USD",
    timezone: "UTC",
    ...(scopes ? { scopes } : {}),
  },
  key: "fixture-key",
  exp: 1800000000,
  sid: "fixture-session-id-0001",
});

describe("buildSetupGuide — step states", () => {
  it("highlights Add a product first when neither needed step is done", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 0, payments: stripeNotSetUp });
    expect(guide.visible).toBe(true);
    expect(guide.doneCount).toBe(0);
    expect(guide.anyUnknown).toBe(false);
    expect(guide.needsMet).toBe(false);
    expect(guide.readyMessage).toBeNull();
    expect(guide.needed.map((s) => [s.id, s.status, s.current])).toEqual([
      ["product", "pending", true],
      ["payments", "pending", false],
    ]);
    expect(guide.needed[0]!.detail).toBe("Publish an active product so shoppers have something to buy.");
    expect(guide.needed[1]!.detail).toBe("Connect a payment provider so customers can pay at checkout.");
  });

  it("ticks Add a product and highlights Take payments once an active product exists", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 1, payments: stripeNotSetUp });
    expect(guide.doneCount).toBe(1);
    expect(guide.needsMet).toBe(false);
    expect(guide.needed.map((s) => [s.id, s.status, s.done, s.current])).toEqual([
      ["product", "done", true, false],
      ["payments", "pending", false, true],
    ]);
    expect(guide.needed[0]!.detail).toBe("Publish an active product so shoppers have something to buy.");
    expect(guide.needed[1]!.ctaLabel).toBe("Set up payments");
    expect(guide.needed[1]!.detail).toBe("Connect a payment provider so customers can pay at checkout.");
  });

  it("ticks Take payments and highlights Add a product when payments are usable first", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 0, payments: stripeUsable });
    expect(guide.doneCount).toBe(1);
    expect(guide.needsMet).toBe(false);
    expect(guide.needed.map((s) => [s.id, s.status, s.done, s.current])).toEqual([
      ["product", "pending", false, true],
      ["payments", "done", true, false],
    ]);
    expect(guide.needed[1]!.detail).toBeNull();
  });

  it("marks the store ready to sell when both needed steps are done and keeps optional links", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 1, payments: stripeUsable });
    expect(guide.doneCount).toBe(2);
    expect(guide.anyUnknown).toBe(false);
    expect(guide.needsMet).toBe(true);
    expect(guide.readyMessage).toBe("Both steps are done. Place an order yourself to see your checkout work.");
    expect(guide.needed.every((s) => s.done && !s.current)).toBe(true);
    expect(guide.optional.map((o) => o.href)).toEqual([
      "/settings/shipping",
      "/settings/taxes",
      "/discounts/new",
      "/content/pages",
      "/users",
      "/settings/archway/api-access",
      "/keys",
    ]);
  });
});

describe("buildSetupGuide — connected but not usable payments", () => {
  it("keeps Take payments open in test mode, because no real money arrives", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 1, payments: stripeTestMode });
    expect(guide.needsMet).toBe(false);
    expect(guide.readyMessage).toBeNull();
    expect(guide.needed[1]).toMatchObject({ id: "payments", status: "pending", current: true, ctaLabel: "Review payments", detail: "Test mode takes no real money." });
  });

  it("uses the Payments page sentence when live payments are turned off on the host", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 1, payments: stripeLiveBlocked });
    const pay = guide.needed[1]!;
    expect(pay.status).toBe("pending");
    expect(pay.done).toBe(false);
    expect(pay.current).toBe(true);
    expect(pay.ctaLabel).toBe("Review payments");
    expect(pay.detail).toBe("Live payments are turned off where this store is hosted, so the live key is not used yet.");
  });

  it("shows the Stripe Connect banner even while Add a product is still open", () => {
    const payments: SetupPaymentsSnapshot = {
      provider: { name: "Stripe", connected: true, mode: "live", livePaymentsAllowed: true, usable: false },
      connect: {
        enabled: true, authMode: "connect_standard", testEnabled: true, liveEnabled: true, live: true,
        chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: true,
        capabilitiesSyncedAt: null, lastDisconnectedAt: null, disconnected: false, domains: [],
        banner: "Stripe has disabled charges. Review your account in the Stripe Dashboard.",
      },
    };
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 0, payments });
    expect(guide.needed[1]!.status).toBe("pending");
    expect(guide.needed[1]!.detail).toBe("Stripe has disabled charges. Review your account in the Stripe Dashboard.");
  });

  it("deduplicates the PayPal Connect banner and provider problems", () => {
    const banner = "PayPal payments are suspended. Check your seller permissions and email confirmation.";
    const payments: SetupPaymentsSnapshot = {
      provider: { id: "paypal", name: "Direct PayPal", connected: true, mode: "live", livePaymentsAllowed: true, usable: false, problems: [banner] },
      paypalConnect: {
        authMode: "oauth_partner", testEnabled: true, liveEnabled: true, live: true, usable: false,
        disconnected: false, banner, chargesEnabled: false, detailsSubmitted: true,
        capabilitiesSyncedAt: null, lastDisconnectedAt: null,
      },
    };
    expect(paymentsLeftText(payments)).toBe(banner);
  });

  it("uses non-Stripe provider problems without leaking an unrelated Stripe Connect banner", () => {
    const payments: SetupPaymentsSnapshot = {
      provider: {
        id: "adyen", name: "Adyen", connected: true, mode: "live", livePaymentsAllowed: false, usable: false,
        problems: ["Live payments are off for this deployment.", "A live account needs its live endpoint prefix."],
      },
      connect: {
        enabled: true, authMode: "connect_standard", testEnabled: true, liveEnabled: true, live: true,
        chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: false,
        capabilitiesSyncedAt: null, lastDisconnectedAt: null, disconnected: true, domains: [],
        banner: "Stripe is disconnected. Reconnect to process pending payments, refunds and disputes.",
      },
    };
    expect(paymentsLeftText(payments)).toBe(
      "Live payments are turned off where this store is hosted, so the live key is not used yet. A live account needs its live endpoint prefix.",
    );
  });

  it("falls back to the Payments page status phrase when connected with no specific reason", () => {
    const payments: SetupPaymentsSnapshot = {
      provider: { name: "Stripe", connected: true, mode: "test", livePaymentsAllowed: false, usable: false },
    };
    expect(paymentsLeftText(payments)).toBe("Not accepting payments.");
  });

  it("shows the disconnected Stripe Connect banner when re-connection is needed", () => {
    const payments: SetupPaymentsSnapshot = {
      provider: { name: "Stripe", connected: false, mode: null, livePaymentsAllowed: false, usable: false },
      connect: {
        enabled: true, authMode: "connect_standard", testEnabled: true, liveEnabled: true, live: false,
        chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: false,
        capabilitiesSyncedAt: null, lastDisconnectedAt: "2026-12-01T00:00:00Z", disconnected: true, domains: [],
        banner: "Stripe is disconnected. Reconnect to process pending payments, refunds and disputes.",
      },
    };
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 1, payments });
    expect(guide.needed[1]!.ctaLabel).toBe("Review payments");
    expect(guide.needed[1]!.detail).toBe("Stripe is disconnected. Reconnect to process pending payments, refunds and disputes.");
  });
});

describe("buildSetupGuide — failed reads", () => {
  it("marks a failed product read as unknown, not pending, and highlights open payments", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: null, payments: stripeNotSetUp });
    expect(guide.anyUnknown).toBe(true);
    expect(guide.needsMet).toBe(false);
    expect(guide.needed.map((s) => [s.id, s.status, s.done, s.current, s.detail])).toEqual([
      ["product", "unknown", false, false, null],
      ["payments", "pending", false, true, "Connect a payment provider so customers can pay at checkout."],
    ]);
  });

  it("marks a failed payments read as unknown and never claims ready to sell", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 1, payments: null });
    expect(guide.anyUnknown).toBe(true);
    expect(guide.doneCount).toBe(1);
    expect(guide.needsMet).toBe(false);
    expect(guide.readyMessage).toBeNull();
    expect(guide.needed.map((s) => [s.id, s.status, s.done, s.current, s.detail])).toEqual([
      ["product", "done", true, false, "Publish an active product so shoppers have something to buy."],
      ["payments", "unknown", false, false, null],
    ]);
  });

  it("leaves both steps unticked and without alarm details when both reads fail", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: null, payments: null });
    expect(guide.anyUnknown).toBe(true);
    expect(guide.doneCount).toBe(0);
    expect(guide.needsMet).toBe(false);
    expect(guide.needed.every((s) => s.status === "unknown" && !s.done && !s.current && s.detail === null)).toBe(true);
  });
});

describe("buildSetupGuide — roles and scopes", () => {
  it("gives an owner every step and routes shipping and taxes to their own pages", () => {
    expect(setupGuideReads("owner")).toEqual({ products: true, payments: true });
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 0, payments: stripeNotSetUp });
    expect(guide.needed.map((s) => s.href)).toEqual(["/products/new", "/settings/payments"]);
    expect(guide.optional.map((o) => o.href)).toEqual([
      "/settings/shipping",
      "/settings/taxes",
      "/discounts/new",
      "/content/pages",
      "/users",
      "/settings/archway/api-access",
      "/keys",
    ]);
    expect(guide.optional.some((o) => o.href === "/settings")).toBe(false);
  });

  it("gives full staff Payments, Shipping and Taxes (matching PaymentsPage) but hides People", () => {
    expect(setupGuideReads("staff", [])).toEqual({ products: true, payments: true });
    expect(setupGuideReads("staff", ["finance"])).toEqual({ products: true, payments: true });
    const guide = buildSetupGuide({ role: "staff", scopes: ["finance"], activeProductsCount: 0, payments: stripeNotSetUp });
    expect(guide.needed.map((s) => s.id)).toEqual(["product", "payments"]);
    expect(guide.optional.map((o) => o.id)).toEqual(["shipping", "taxes", "discount", "page"]);
  });

  it("limits scoped staff to the resources their key may write", () => {
    const catalogScopes = ["read_products", "write_products", "read_content", "write_content"];
    expect(setupGuideReads("staff", catalogScopes)).toEqual({ products: true, payments: false });
    const catalog = buildSetupGuide({ role: "staff", scopes: catalogScopes, activeProductsCount: 1, payments: null });
    expect(catalog.needed.map((s) => s.id)).toEqual(["product"]);
    expect(catalog.optional.map((o) => o.id)).toEqual(["page"]);
    expect(catalog.needsMet).toBe(false);

    const readOnlyScopes = ["read_orders", "read_products", "read_customers"];
    expect(setupGuideReads("staff", readOnlyScopes)).toEqual({ products: false, payments: false });
    const readOnly = buildSetupGuide({ role: "staff", scopes: readOnlyScopes, activeProductsCount: null, payments: null });
    expect(readOnly.visible).toBe(false);
  });

  it("hides Payments, Shipping, Taxes and People from an agent and never claims ready to sell", () => {
    expect(setupGuideReads("agent")).toEqual({ products: true, payments: false });
    const guide = buildSetupGuide({ role: "agent", activeProductsCount: 1, payments: stripeUsable });
    expect(guide.needed.map((s) => s.id)).toEqual(["product"]);
    expect(guide.optional.map((o) => o.id)).toEqual(["discount", "page"]);
    expect(guide.needsMet).toBe(false);
    expect(guide.readyMessage).toBeNull();
  });
});

describe("SetupGuideCard markup", () => {
  it("keeps the description and no link for a done step, and a CTA for the next open step", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 1, payments: stripeLiveBlocked });
    const html = renderToStaticMarkup(createElement(SetupGuideCard, { guide }));
    expect(html).toContain('data-testid="setup-guide"');
    expect(html).toContain("Get ready to sell");
    expect(html).toContain("Needed to sell");
    expect(html).toContain("When you are ready");
    expect(html).toContain("1 of 2 steps done");
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="1"');
    expect(html).toContain("Invite people");
    expect(html).toContain('data-step="product" data-state="done"');
    expect(html).toContain(">Done</span>");
    expect(html).toContain('Publish an active product so shoppers have something to buy.');
    expect(html).not.toContain('href="/products/new"');
    expect(html).toContain('data-step="payments" data-state="current"');
    expect(html).toContain('href="/settings/payments"');
    expect(html).toContain("Live payments are turned off where this store is hosted, so the live key is not used yet.");
    expect(html).toContain('href="/settings/shipping"');
    expect(html).toContain('href="/settings/taxes"');
    expect(html).not.toContain('href="/settings"');
    expect(html).not.toContain('role="alert"');
  });

  it("shows no tick, no progress bar and no alert when a read fails", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: null, payments: null });
    const html = renderToStaticMarkup(createElement(SetupGuideCard, { guide }));
    expect(html).toContain('data-testid="setup-guide-count">Progress unavailable<');
    expect(html).not.toContain('role="progressbar"');
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain(">Done<");
    expect(html).not.toContain("data-state=\"done\"");
    expect(html).toContain('href="/products/new"');
    expect(html).toContain('href="/settings/payments"');
  });

  it("shows the ready line and keeps When you are ready once both needed steps are done", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 1, payments: stripeUsable });
    const html = renderToStaticMarkup(createElement(SetupGuideCard, { guide }));
    expect(html).toContain('data-testid="setup-guide-ready"');
    expect(html).toContain("Both steps are done. Place an order yourself to see your checkout work.");
    expect(html).toContain("When you are ready");
    expect(html).not.toContain('href="/products/new"');
    expect(html).not.toContain('href="/settings/payments"');
    expect(html).toContain('href="/settings/shipping"');
  });
});

describe("resolveSetupGuideMode — Day-0 vs Active/Shadow auto-collapse", () => {
  it("expands only for Day-0 non-shadow stores and collapses once orders arrive or store is shadow", () => {
    expect(resolveSetupGuideMode({ hasVisibleSteps: true, ordersLoaded: true, totalOrdersCount: 0, isShadowStore: false })).toBe("expanded");
    expect(resolveSetupGuideMode({ hasVisibleSteps: true, ordersLoaded: true, totalOrdersCount: 1, isShadowStore: false })).toBe("collapsed");
    expect(resolveSetupGuideMode({ hasVisibleSteps: true, ordersLoaded: true, totalOrdersCount: 0, isShadowStore: true })).toBe("collapsed");
    expect(resolveSetupGuideMode({ hasVisibleSteps: true, ordersLoaded: true, totalOrdersCount: 42, isShadowStore: true })).toBe("collapsed");
    expect(resolveSetupGuideMode({ hasVisibleSteps: true, ordersLoaded: true, totalOrdersCount: 42, isShadowStore: true, forceInspect: true })).toBe("expanded");
    expect(resolveSetupGuideMode({ hasVisibleSteps: true, ordersLoaded: false, totalOrdersCount: 0 })).toBe("hidden");
    expect(resolveSetupGuideMode({ hasVisibleSteps: false, ordersLoaded: true, totalOrdersCount: 0 })).toBe("hidden");
    expect(hasSetupGuideSteps("owner")).toBe(true);
    expect(hasSetupGuideSteps("staff", ["read_orders", "read_products"])).toBe(false);
  });

  it("does not flash the alternate dashboard while checking a new store", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 1, payments: stripeNotSetUp });
    const render = (storeStatusLoading: boolean) => renderToStaticMarkup(
      createElement(
        FrameSlotsProvider,
        { setPage: () => {}, settingsColumn: null, setSettingsHref: () => {}, isShadowStore: null, storeStatusLoading },
        createElement(HomeSetupGuide, { guide }, "Alternate dashboard"),
      ),
    );
    expect(render(true)).not.toContain("Alternate dashboard");
    expect(render(true)).toContain("Inspect setup");
    expect(render(false)).toContain("Alternate dashboard");
  });

  it("keeps payment setup quiet until Console identifies the store, unless explicitly opened", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 1, payments: stripeNotSetUp });
    const render = (forceInspect: boolean) => renderToStaticMarkup(
      createElement(
        FrameSlotsProvider,
        { setPage: () => {}, settingsColumn: null, setSettingsHref: () => {}, isShadowStore: null },
        createElement(HomeSetupGuide, { guide, forceInspect }),
      ),
    );
    expect(render(false)).toContain("Inspect setup");
    expect(render(false)).not.toMatch(/Store active|Test store|Shadow store|Take payments/);
    expect(render(true)).toContain('data-testid="setup-guide"');
  });

  it("collapses HomeSetupGuide into a quiet shadow pill when FrameSlots reports isShadowStore=true even on a 0-order store", () => {
    const guide = buildSetupGuide({ role: "owner", activeProductsCount: 1, payments: stripeNotSetUp });
    const shadowHtml = renderToStaticMarkup(
      createElement(
        FrameSlotsProvider,
        { setPage: () => {}, settingsColumn: null, setSettingsHref: () => {}, isShadowStore: true },
        createElement(HomeSetupGuide, { guide }),
      ),
    );
    expect(shadowHtml).toContain('data-testid="setup-guide-collapsed"');
    expect(shadowHtml).toContain("Test store");
    expect(shadowHtml).not.toContain("Shadow store");
    expect(shadowHtml).toContain("Inspect setup");
    expect(shadowHtml).not.toContain('data-testid="setup-guide"');
    expect(shadowHtml).not.toContain("Take payments");

    const day0Html = renderToStaticMarkup(
      createElement(
        FrameSlotsProvider,
        { setPage: () => {}, settingsColumn: null, setSettingsHref: () => {}, isShadowStore: false },
        createElement(HomeSetupGuide, { guide }),
      ),
    );
    expect(day0Html).toContain('data-testid="setup-guide"');
    expect(day0Html).not.toContain('data-testid="setup-guide-collapsed"');

    const pillHtml = renderToStaticMarkup(createElement(SetupGuideCollapsedPill, { isShadow: false, href: "/?setup=1" }));
    expect(pillHtml).toContain("Store active");
    expect(pillHtml).toContain("Inspect setup");
    expect(pillHtml).toContain('href="/?setup=1"');
  });
});

describe("HomePage setup guide reads", () => {
  async function renderHome(query: { setup?: string; range?: string } = {}) {
    const stream = await renderToReadableStream(await HomePage({ searchParams: Promise.resolve(query) }));
    await stream.allReady;
    return (await new Response(stream).text()).replaceAll("<!-- -->", "");
  }

  const sampleOrder = (number: number, totalMinor = "1000") => ({
    id: `o-${number}`,
    number,
    created: "2026-12-20T00:00:00Z",
    email: `buyer${number}@example.test`,
    currency: "USD",
    totals: {
      subtotalMinor: totalMinor, discountMinor: "0", shippingMinor: "0", taxMinor: "0",
      totalMinor, capturedMinor: totalMinor, refundedMinor: "0",
    },
    financialStatus: "paid",
    fulfillmentStatus: "unfulfilled",
    status: "open",
    attentionReason: null,
    hold: null,
    lineCount: 1,
  });

  beforeEach(() => {
    vi.mocked(requireServerSession).mockResolvedValue(makeSession("owner"));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    [100, "USD", "$1.00"],
    ["3200", "USD", "$32.00"],
    [1200, "JPY", "¥1,200"],
    [1200, undefined, "1,200 minor units (currency not recorded)"],
    ["12x", "USD", null],
    [1.5, "USD", null],
  ] as const)("opens the exact pending approval from both links and displays only a verified amount (%s, %s)", async (amountMinor, currency, expected) => {
    const approvals = ["first", "second"].map(id => ({
      id, action: "cm.payment.refund", requester: { display: "Staff" }, createdAt: "2026-12-20T00:00:00Z",
      status: "pending", movesMoney: true,
      params: id === "first" ? { amountMinor, currency } : { amountMinor: 700, currency: "USD" },
    }));
    const responses: Record<string, unknown> = {
      "/orders": { orders: [sampleOrder(1001)] },
      "/approvals": { approvals },
      "/approvals/count": { count: 2 },
      "/orders/summary": { openUnfulfilledCount: 0 },
      "/reports/low-stock": { report: "low_stock", rows: [] },
      "/reports/overview": { currency: "USD", metrics: { total_sales: 2500, orders: 1 } },
      "/metrics": { metrics: [] },
      "/shop": { ianaTimezone: "UTC" },
    };
    vi.stubGlobal("fetch", async (url: string) => {
      const resource = new URL(url).pathname.replace("/admin/v1/orgs/org-1", "");
      return Response.json(responses[resource]);
    });
    const html = renderToStaticMarkup(await HomePage({ searchParams: Promise.resolve({}) }));
    const rows = [...html.matchAll(/<li\b[^>]*>(.*?)<\/li>/gs)].map(match => match[1]!).filter(row => row.includes(">Review</a>"));
    expect(rows).toHaveLength(2);
    for (const [i, row] of rows.entries()) {
      const href = `/approvals/${approvals[i]!.id}`;
      const shown = row.replace(/<[^>]+>/g, "");
      if (i === 1) expect(shown).toContain("$7.00 · Moves money");
      else if (expected) expect(shown).toContain(`${expected} · Moves money`);
      else expect(shown).not.toMatch(/[$¥]/);
      expect([...row.matchAll(/<a\b[^>]*href="([^"]+)"/g)].map(match => match[1])).toEqual([href, href]);
    }
  });

  it("omits the active store pill and makes no product or payment reads once the store has orders", async () => {
    const paths: string[] = [];
    const ownOrder = sampleOrder(1001);
    const importedOrder = sampleOrder(1000, "2500");
    vi.stubGlobal("fetch", async (url: URL | string) => {
      const u = new URL(String(url));
      paths.push(u.pathname + u.search);
      if (u.pathname.endsWith("/orders")) return Response.json({ orders: [ownOrder, importedOrder] });
      if (u.pathname.endsWith("/approvals")) return Response.json({ approvals: [] });
      if (u.pathname.endsWith("/metrics")) return Response.json({ metrics: [] });
      if (u.pathname.endsWith("/reports/overview")) return Response.json({ currency: "USD", metrics: { total_sales: 3500, orders: 2 } });
      if (u.pathname.endsWith("/shop")) return Response.json({ timezone: "UTC" });
      throw new Error(`unexpected fetch: ${u.pathname}${u.search}`);
    });

    const html = await renderHome();
    expect(html).not.toContain('data-testid="setup-guide"');
    expect(html).not.toContain('data-testid="setup-guide-collapsed"');
    expect(html).not.toContain("Store active");
    expect(html).not.toContain("Inspect setup");
    expect(html).not.toContain('href="/?setup=1"');
    expect(html).not.toContain("Take payments");
    expect(html).toContain("#1001");
    expect(html).toContain("#1000");
    expect(paths.some((p) => p.includes("/products"))).toBe(false);
    expect(paths.some((p) => p.includes("/payments"))).toBe(false);
  });

  it("auto-collapses on imported/migrated orders rather than nagging Take payments above live sales, and expands on demand via ?setup=1", async () => {
    const paths: string[] = [];
    const imported1 = sampleOrder(1001, "1500");
    const imported2 = sampleOrder(1002, "2500");
    vi.stubGlobal("fetch", async (url: URL | string) => {
      const u = new URL(String(url));
      paths.push(u.pathname + u.search);
      if (u.pathname.endsWith("/orders")) return Response.json({ orders: [imported2, imported1] });
      if (u.pathname.endsWith("/approvals")) return Response.json({ approvals: [] });
      if (u.pathname.endsWith("/metrics")) return Response.json({ metrics: [] });
      if (u.pathname.endsWith("/reports/overview")) return Response.json({ currency: "USD", metrics: { total_sales: 4000, orders: 2 } });
      if (u.pathname.endsWith("/shop")) return Response.json({ timezone: "UTC" });
      if (u.pathname.endsWith("/products")) return Response.json({ products: [{ id: "p-1" }], pageInfo: { hasNextPage: false, nextCursor: null } });
      if (u.pathname.endsWith("/payments")) return Response.json(stripeNotSetUp);
      throw new Error(`unexpected fetch: ${u.pathname}${u.search}`);
    });

    const collapsedHtml = await renderHome();
    expect(collapsedHtml).not.toContain('data-testid="setup-guide"');
    expect(collapsedHtml).not.toContain('data-testid="setup-guide-collapsed"');
    expect(collapsedHtml).not.toContain("Take payments");
    expect(collapsedHtml).toContain("$40.00");
    expect(collapsedHtml).toContain("#1002");
    expect(collapsedHtml).toContain("#1001");
    expect(paths.some((p) => p.includes("/products"))).toBe(false);
    expect(paths.some((p) => p.includes("/payments"))).toBe(false);

    // Explicitly inspecting setup via ?setup=1 loads the guide with a quiet Hide link.
    const inspectHtml = await renderHome({ setup: "1", range: "30d" });
    expect(inspectHtml).toContain('data-testid="setup-guide"');
    expect(inspectHtml).toContain('data-testid="setup-guide-dismiss"');
    expect(inspectHtml).toContain('href="/?range=30d"');
    expect(inspectHtml).toContain('data-step="product" data-state="done"');
    expect(inspectHtml).toContain('data-step="payments" data-state="current"');
    expect(paths.some((p) => p.endsWith("/products?first=1&status=active"))).toBe(true);
    expect(paths.some((p) => p.endsWith("/payments"))).toBe(true);
  });

  it("hides both the card and collapsed pill for read-only scoped staff", async () => {
    vi.mocked(requireServerSession).mockResolvedValue(makeSession("staff", ["read_orders", "read_products"]));
    vi.stubGlobal("fetch", async (url: URL | string) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith("/orders")) return Response.json({ orders: [sampleOrder(1001)] });
      if (u.pathname.endsWith("/approvals")) return Response.json({ approvals: [] });
      if (u.pathname.endsWith("/metrics")) return Response.json({ metrics: [] });
      if (u.pathname.endsWith("/reports/overview")) return Response.json({ currency: "USD", metrics: { total_sales: 1000, orders: 1 } });
      if (u.pathname.endsWith("/shop")) return Response.json({ timezone: "UTC" });
      throw new Error(`unexpected fetch: ${u.pathname}${u.search}`);
    });
    const html = await renderHome();
    expect(html).not.toContain('data-testid="setup-guide"');
    expect(html).not.toContain('data-testid="setup-guide-collapsed"');
  });

  it.each([
    ["/approvals/count", 503, true],
    ["/orders/summary", 503, true],
    ["/orders/summary", 200, true], // Older summaries omit the open order count.
    ["/reports/low-stock", 503, true],
    ["/reports/low-stock", 403, false],
    ["", 200, false],
  ] as const)("keeps setup visible and distinguishes a missing count from zero (%s, %i)", async (path, status, warn) => {
    if (status === 403) vi.mocked(requireServerSession).mockResolvedValue(makeSession("staff", ["read_orders", "write_products"]));
    const responses: Record<string, unknown> = {
      "/orders": { orders: [] },
      "/approvals": { approvals: [] },
      "/approvals/count": { count: 0 },
      "/orders/summary": { openUnfulfilledCount: 0 },
      "/reports/low-stock": { report: "low_stock", rows: [] },
      "/reports/overview": { currency: "USD", metrics: { total_sales: 0, orders: 0 } },
      "/metrics": { metrics: [] },
      "/shop": { ianaTimezone: "UTC" },
      "/products": { products: [] },
      "/payments": stripeNotSetUp,
    };
    vi.stubGlobal("fetch", async (url: string) => {
      const resource = new URL(url).pathname.replace("/admin/v1/orgs/org-1", "");
      if (resource === path) return Response.json(status === 200 ? {} : { error: "private detail" }, { status });
      return Response.json(responses[resource]);
    });
    const html = await renderHome({ range: "30d" });
    expect(html).toContain('data-testid="setup-guide"');
    expect(html).not.toContain("Needs you");
    expect(html).not.toContain("private detail");
    expect(html.includes("Some task counts are unavailable.")).toBe(warn);
    expect(html.includes('href="/?range=30d"')).toBe(warn);
    if (status === 403) expect(html).not.toContain("/inventory/levels");
  });

  it("reads active products and payments for a Day-0 shop (0 orders) and handles a failed payments read quietly", async () => {
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (url: URL | string) => {
      const u = new URL(String(url));
      paths.push(u.pathname + u.search);
      if (u.pathname.endsWith("/orders")) return Response.json({ orders: [] });
      if (u.pathname.endsWith("/approvals")) return Response.json({ approvals: [] });
      if (u.pathname.endsWith("/metrics")) return Response.json({ metrics: [] });
      if (u.pathname.endsWith("/reports/overview")) return Response.json({ currency: "USD", metrics: { total_sales: 0, orders: 0 } });
      if (u.pathname.endsWith("/shop")) return Response.json({ timezone: "UTC" });
      if (u.pathname.endsWith("/products")) return Response.json({ products: [{ id: "p-1" }], pageInfo: { hasNextPage: false, nextCursor: null } });
      if (u.pathname.endsWith("/payments")) return Response.json({ error: "unavailable" }, { status: 503 });
      if (u.pathname.endsWith("/approvals/count")) return Response.json({ count: 0 });
      if (u.pathname.endsWith("/orders/summary")) return Response.json({ openUnfulfilledCount: 0 });
      if (u.pathname.endsWith("/reports/low-stock")) return Response.json({ report: "low_stock", rows: [] });
      throw new Error(`unexpected fetch: ${u.pathname}${u.search}`);
    });

    const html = await renderHome();
    expect(paths.some((p) => p.endsWith("/products?first=1&status=active"))).toBe(true);
    expect(paths.some((p) => p.endsWith("/payments"))).toBe(true);
    expect(html).toContain('data-testid="setup-guide"');
    expect(html).toContain('data-step="product" data-state="done"');
    expect(html).toContain(">Done</span>");
    expect(html).toContain('data-step="payments" data-state="unknown"');
    expect(html).not.toContain('role="alert"');
  });

  it("skips the payments read for an agent on a new shop", async () => {
    vi.mocked(requireServerSession).mockResolvedValue(makeSession("agent"));
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (url: URL | string) => {
      const u = new URL(String(url));
      paths.push(u.pathname + u.search);
      if (u.pathname.endsWith("/orders")) return Response.json({ orders: [] });
      if (u.pathname.endsWith("/approvals")) return Response.json({ approvals: [] });
      if (u.pathname.endsWith("/metrics")) return Response.json({ metrics: [] });
      if (u.pathname.endsWith("/reports/overview")) return Response.json({ currency: "USD", metrics: { total_sales: 0, orders: 0 } });
      if (u.pathname.endsWith("/shop")) return Response.json({ timezone: "UTC" });
      if (u.pathname.endsWith("/products")) return Response.json({ products: [], pageInfo: { hasNextPage: false, nextCursor: null } });
      throw new Error(`unexpected fetch: ${u.pathname}${u.search}`);
    });

    const html = await renderHome();
    expect(paths.some((p) => p.endsWith("/products?first=1&status=active"))).toBe(true);
    expect(paths.some((p) => p.includes("/payments"))).toBe(false);
    expect(html).toContain('data-testid="setup-guide"');
    expect(html).not.toContain('href="/settings/payments"');
    expect(html).not.toContain('href="/settings/shipping"');
    expect(html).not.toContain('href="/settings/taxes"');
    expect(html).not.toContain('href="/users"');
  });

  it("reports a failed metrics read even when the overview is available", async () => {
    vi.stubGlobal("fetch", async (url: URL | string) => {
      const { pathname } = new URL(String(url));
      if (pathname.endsWith("/orders")) return Response.json({ orders: [sampleOrder(1001)] });
      if (pathname.endsWith("/approvals")) return Response.json({ approvals: [] });
      if (pathname.endsWith("/metrics")) return Response.json({ error: "down" }, { status: 503 });
      if (pathname.endsWith("/reports/overview")) return Response.json({ currency: "USD", metrics: { total_sales: 1000, orders: 1 } });
      if (pathname.endsWith("/shop")) return Response.json({ timezone: "UTC" });
      throw new Error(`unexpected fetch: ${pathname}`);
    });

    const html = await renderHome();
    expect(html).toContain('role="alert"');
    expect(html).toContain("#1001");
  });

  it("does not show the setup guide or make extra reads when recent orders fail to load", async () => {
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (url: URL | string) => {
      const u = new URL(String(url));
      paths.push(u.pathname + u.search);
      if (u.pathname.endsWith("/orders") && u.searchParams.get("limit") === "6") return Response.json({ error: "down" }, { status: 503 });
      if (u.pathname.endsWith("/orders")) return Response.json({ orders: [] });
      if (u.pathname.endsWith("/approvals")) return Response.json({ approvals: [] });
      if (u.pathname.endsWith("/metrics")) return Response.json({ metrics: [] });
      if (u.pathname.endsWith("/reports/overview")) return Response.json({ currency: "USD", metrics: { total_sales: 0, orders: 0 } });
      if (u.pathname.endsWith("/shop")) return Response.json({ timezone: "UTC" });
      throw new Error(`unexpected fetch: ${u.pathname}${u.search}`);
    });

    const html = await renderHome();
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("No orders yet");
    expect(html).not.toContain('data-testid="setup-guide"');
    expect(paths.some((p) => p.includes("/products"))).toBe(false);
    expect(paths.some((p) => p.includes("/payments"))).toBe(false);
  });
});

vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ push: vi.fn() }) }));
