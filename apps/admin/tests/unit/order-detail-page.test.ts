// The order page for an order placed at checkout, as the engine returns it: the customer's address, the fulfilment on the timeline, the notice choice.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/orders/ord-1",
  useSearchParams: () => new URLSearchParams(),
  notFound: () => { throw new Error("not found"); },
}));
vi.mock("../../src/lib/principal.ts", () => ({
  requireServerSession: vi.fn(async () => ({
    key: "test-key",
    principal: { id: "p1", kind: "person", role: "owner", display: "Owner", name: "Owner", orgId: "org1", shopName: "Shop", currency: "USD" },
  })),
}));
vi.mock("../../src/lib/views.ts", () => ({ savedViewsFor: vi.fn(async () => []) }));
// The fulfilment section is an async server component that loads its own data; a static render cannot wait for it. Its cards have their own unit test (fulfillment-holds.test.ts).
vi.mock("../../src/app/(admin)/orders/[id]/fulfillment-section.tsx", () => ({ FulfillmentSection: () => null }));
// Likewise the shipping labels section (tests/unit/shipping-labels.test.ts renders its card).
vi.mock("../../src/app/(admin)/orders/[id]/shipping-labels-section.tsx", () => ({ ShippingLabelsSection: () => null }));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: vi.fn(async () => "UTC") }));

const address = {
  name: "Ada Lovelace", firstName: "Ada", lastName: "Lovelace", company: null, address1: "1 Main St", address2: "Apt 2", city: "Toronto",
  province: null, provinceCode: "ON", zip: "M5V 1A1", country: "Canada", countryCode: "CA", phone: "+14165550100",
};
const email = "ada@example.com";
const event = { status: "delivered", message: null, happenedAt: "2026-12-03T10:00:00Z", source: "manual" };
let fulfillments: unknown[] = [];
let legacyContracts = false;
let orderPending: Promise<void> | undefined;
let commentsPending: Promise<void> | undefined;
type Attribute = { key: string; value: string };
const line = (over: Record<string, unknown> = {}) => ({ id: "l1", productId: null, variantId: null, productTitle: "Tee", variantTitle: "Large", sku: null, quantity: 2, unitPriceMinor: "1000", discountMinor: "0", taxMinor: "0", requiresShipping: true, attributes: [] as Attribute[], ...over });
let lines = [line()];
let metafields: { id: string; namespace: string; key: string; value: string }[] = [];
let metafieldError: number | null = null;
let orderAttributes: Attribute[] = [];
let source: "shopify" | null = null;
let orderStatus: "open" | "cancelled" = "open";
let summary: Record<string, unknown> = {};
let details: Record<string, unknown> = {};
let scheduleError: number | null = null;

vi.mock("../../src/lib/engine.ts", () => ({
  engineOrgFetch: vi.fn(async (_s: unknown, path: string) => {
    if (path === "/orders/ord-1/payment-schedules") {
      if (scheduleError) return { ok: false, status: scheduleError, error: "Private schedule error" };
      return { ok: true, status: 200, data: { schedules: [], currency: "USD", remainingBalanceMinor: "1000" } };
    }
    if (path === "/orders/ord-1/fulfillments?includeEvents=true") return { ok: true, status: 200, data: { fulfillments } };
    if (path === "/fulfillment-services") return { ok: true, status: 200, data: { fulfillmentServices: [] } };
    if (path === "/fulfillments/f3/events") return { ok: true, status: 200, data: { events: [{ ...event, id: "legacy" }] } };
    if (legacyContracts && path.startsWith("/subscription-contracts?")) {
      const scoped = path.includes("originOrderId=ord-1");
      return { ok: true, status: 200, data: { contracts: [{ id: scoped ? "wanted" : "unrelated", originOrderId: scoped ? "ord-1" : "other", status: "active" }] } };
    }
    if (path.endsWith("/comments?first=100")) {
      await commentsPending;
      return { ok: true, status: 200, data: { comments: [] } };
    }
    if (path.endsWith("/post-purchase-offers")) return { ok: true, status: 200, data: { postPurchaseOffers: [] } };
    if (path.endsWith("/edit-sessions")) return { ok: true, status: 200, data: { calculatedOrders: [] } };
    if (path === "/orders/ord-1" || path === "/orders/1001") {
      await orderPending;
      return {
        ok: true, status: 200,
        data: {
          order: {
            id: "ord-1", number: 1001, legacyId: "1", placedAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z", created: "2026-12-01T12:00:00Z",
            email, phone: null, customerName: "Ada Lovelace", currency: "USD", stripeAmountTotalMinor: "2000", status: orderStatus, financialStatus: "paid",
            fulfillmentStatus: fulfillments.length ? "fulfilled" : "unfulfilled", attentionReason: null, hold: null, tags: [], note: null, attributes: orderAttributes,
            shippingAddress: address, billingAddress: { ...address, provinceCode: null, phone: null }, shippingMethod: null, version: 3, source,
            totals: { subtotalMinor: "2000", discountMinor: "0", shippingMinor: "0", taxMinor: "0", totalMinor: "2000", capturedMinor: "2000", refundedMinor: "0" },
            stripe: { checkoutSessionId: null, paymentIntentId: null, chargeId: null },
            ...summary,
          },
          lines,
          discounts: [], paymentTransactions: [], refunds: [], customer: { id: "cus-1", firstName: "Ada", lastName: "Lovelace", email, legacyId: "1", phone: null, acceptsMarketing: true, created: "2026-12-01T12:00:00Z" }, edits: [], fulfillments,
          ...details,
        },
      };
    }
    if (path.startsWith("/metafields?")) {
      if (metafieldError) return { ok: false, status: metafieldError, error: "Private engine detail" };
      return { ok: true, status: 200, data: { metafields } };
    }
    if (path.startsWith("/finance/disputes")) return { ok: true, status: 200, data: { disputes: [] } };
    if (path.startsWith("/locations")) return { ok: true, status: 200, data: { locations: [{ id: "loc1", name: "Warehouse", active: true, isDefault: true }] } };
    if (path.startsWith("/orders")) return { ok: true, status: 200, data: { orders: [], pageInfo: { hasNextPage: false, nextCursor: null } } };
    return { ok: true, status: 200, data: { contracts: [] } };
  }),
}));

import { requireServerSession } from "../../src/lib/principal.ts";
import { engineOrgFetch } from "../../src/lib/engine.ts";
import OrderDetailPage from "../../src/app/(admin)/orders/[id]/page.tsx";

const render = async (id = "ord-1") => {
  const element = await OrderDetailPage({ params: Promise.resolve({ id }) });
  return renderToStaticMarkup(createElement(TooltipProvider, null, element));
};
const addressHtml = (out: string, heading: string) => out.slice(out.indexOf(heading), out.indexOf("</address>", out.indexOf(heading)));

describe("order-scoped reads", () => {
  beforeEach(() => { vi.mocked(engineOrgFetch).mockClear(); });
  afterEach(() => { metafields = []; metafieldError = null; legacyContracts = false; fulfillments = []; });

  it("links to the customer by ID without reading unrelated orders", async () => {
    const out = await render();
    expect(out).toContain('href="/customers/cus-1"');
    expect(out).not.toContain("?email=");
    expect(vi.mocked(engineOrgFetch).mock.calls.some(([, path]) => path.startsWith("/orders?"))).toBe(false);
  });

  it("opens a private printable invoice beside the packing slip", async () => {
    const out = await render();
    expect(out).toContain('href="/api/packing-slips?document=invoice&amp;orders=1001" target="_blank" rel="noreferrer">Print invoice</a>');
    expect(out).toContain('href="/api/packing-slips?orders=1001"');
  });

  it("starts reference reads before the order resolves and loads metafields without waiting for comments", async () => {
    let resolveOrder!: () => void;
    let resolveComments!: () => void;
    orderPending = new Promise<void>((resolve) => { resolveOrder = resolve; });
    commentsPending = new Promise<void>((resolve) => { resolveComments = resolve; });
    const page = render("1001");
    const paths = () => vi.mocked(engineOrgFetch).mock.calls.map(([, path]) => path);
    try {
      await vi.waitFor(() => expect(paths()).toEqual(expect.arrayContaining([
        "/subscription-contracts?originOrderRef=1001&limit=20",
        "/finance/disputes?orderRef=1001&limit=50",
        "/orders/1001/post-purchase-offers",
      ])));
      resolveOrder();
      await vi.waitFor(() => expect(paths()).toContain("/metafields?ownerType=ORDER&ownerId=ord-1"));
    } finally {
      resolveOrder();
      resolveComments();
      orderPending = commentsPending = undefined;
      await page;
    }
  });

  it("scopes contracts, disputes and offers to the order reference and hides empty metafields", async () => {
    const out = await render("1001");
    const paths = vi.mocked(engineOrgFetch).mock.calls.map(([, path]) => path);
    expect(paths.filter(path => path.startsWith("/subscription-contracts"))).toEqual(["/subscription-contracts?originOrderRef=1001&limit=20"]);
    expect(paths).toContain("/finance/disputes?orderRef=1001&limit=50");
    expect(paths).toContain("/orders/1001/post-purchase-offers");
    expect(paths).toContain("/metafields?ownerType=ORDER&ownerId=ord-1");
    expect(out).not.toContain('data-testid="order-metafields"');
  });

  it("recovers the order's contracts when an older engine ignores the reference filter", async () => {
    legacyContracts = true;
    const out = await render();
    expect(out).toContain('href="/subscriptions/wanted"');
    expect(out).not.toContain('href="/subscriptions/unrelated"');
  });

  it("batches shipment events and fetches only missing histories on older engines", async () => {
    const { FulfillmentSection } = await vi.importActual<typeof import("../../src/app/(admin)/orders/[id]/fulfillment-section.tsx")>(
      "../../src/app/(admin)/orders/[id]/fulfillment-section.tsx",
    );
    const shipment = { id: "f1", status: "success", fulfillmentOrderId: null, locationId: null, shipmentStatus: null,
      tracking: { company: null, number: null, url: null }, created: "2026-12-02T10:00:00Z", version: 1 };
    fulfillments = [
      { ...shipment, events: [{ ...event, id: "inline" }] },
      { ...shipment, id: "f2", events: [] },
      { ...shipment, id: "f3" },
      { ...shipment, id: "f4", status: "cancelled" },
    ];
    const cards = await FulfillmentSection({
      session: await requireServerSession(), orderId: "ord-1", orderNumber: 1001,
      initialFulfillmentOrders: [], initialLocations: [], initialFulfillments: [shipment],
    });
    const paths = vi.mocked(engineOrgFetch).mock.calls.map(([, path]) => path);
    expect(paths).toContain("/orders/ord-1/fulfillments?includeEvents=true");
    expect(paths.filter(path => path.endsWith("/events"))).toEqual(["/fulfillments/f3/events"]);
    expect(cards.props.fulfillments).toMatchObject([
      { id: "f1", events: [{ id: "inline" }] }, { id: "f2", events: [] }, { id: "f3", events: [{ id: "legacy" }] },
    ]);
  });

  it("keeps restricted metafields hidden", async () => {
    metafieldError = 403;
    const out = await render();
    expect(out).not.toContain("Metafields");
    expect(out).not.toContain("Private engine detail");
  });

  it("distinguishes a temporary load failure from an empty order without exposing engine details", async () => {
    metafieldError = 503;
    const out = await render();
    expect(out).toContain("Could not load order metafields.");
    expect(out).not.toContain("Private engine detail");
    expect(out).toContain("Customer</h2>");
  });

  it("pairs each value with its namespace even when keys repeat", async () => {
    metafields = [
      { id: "m1", namespace: "archway_convert", key: "attribution_source", value: "newsletter" },
      { id: "m2", namespace: "custom", key: "attribution_source", value: "paid & organic" },
    ];
    const out = await render();
    expect(out).toMatch(/archway_convert\.attribution_source<\/dt><dd[^>]*>newsletter<\/dd>/);
    expect(out).toMatch(/custom\.attribution_source<\/dt><dd[^>]*>paid &amp; organic<\/dd>/);
  });

  it("renders qualified keys and escapes metafield values as text", async () => {
    metafields = [{ id: "m1", namespace: "archway_convert", key: "attribution_source", value: "<script>alert(1)</script>" }];
    const out = await render();
    expect(out).toContain('data-testid="order-metafields"');
    expect(out).toContain("archway_convert.attribution_source");
    expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(out).not.toContain("<script>alert(1)</script>");
  });
});

describe("conversion summary", () => {
  afterEach(() => { metafields = []; orderAttributes = []; });
  const card = (out: string) => out.slice(out.indexOf('data-testid="order-conversion-summary"'), out.indexOf("Order risk"));

  it("keeps the empty message without attribution data", async () => {
    expect(card(await render())).toContain("any conversion details available for this order");
  });

  it("shows attribution as text", async () => {
    metafields = [{ id: "m1", namespace: "archway_convert", key: "attribution_source", value: "<img src=x>" }];
    orderAttributes = [{ key: "_utm_campaign", value: "spring" }, { key: "referrer", value: "javascript:alert(1)" }];
    const out = card(await render());
    expect(out).toContain("&lt;img src=x&gt;");
    expect(out).toContain("spring");
    expect(out).not.toMatch(/<img|<a |href=/);
    expect(out).not.toContain("any conversion details available");
  });
});

describe("order page, an order placed at checkout", () => {
  it("shows the customer's address on the shipping and billing cards: street, city, region, postcode, country", async () => {
    const out = await render();
    const shipping = addressHtml(out, "Shipping address");
    for (const line of ["Ada Lovelace", "1 Main St", "Apt 2", "Toronto, ON M5V 1A1", "Canada", "+14165550100"]) expect(shipping).toContain(line);
    const billing = addressHtml(out, "Billing address");
    expect(billing).toContain("Toronto, M5V 1A1");
    expect(out).not.toContain("No address provided");
  });

  it("puts a fulfilment on the timeline, with its tracking", async () => {
    fulfillments = [{ id: "f1", status: "success", tracking: { company: "UPS", number: "1Z999", url: null }, notifyCustomer: true, created: "2026-12-02T10:00:00Z", cancelledAt: null, lines: [{ orderLineId: "l1", quantity: 2 }] }];
    const out = await render();
    expect(out).toContain("Fulfilled #1001-F1");
    expect(out).toContain("UPS 1Z999");
    expect(out).toContain("Shipment email requested");
    fulfillments = [];
  });
});

describe("order page, line properties and the order's additional details", () => {
  const props = [
    { key: "Character", value: "Conrad <b>" }, { key: "_avatarId", value: "av_1" }, { key: "Blank", value: " " }, { key: "_storyTemplateId", value: "tpl_9" },
  ];
  beforeEach(() => { lines = [line()]; orderAttributes = []; fulfillments = []; });

  it("wraps long SKUs and gives prices a separate row on narrow screens", async () => {
    const sku = "ABC".repeat(40);
    lines = [line({ sku })];
    const out = await render();
    const item = out.slice(out.lastIndexOf("<li ", out.indexOf(sku)), out.indexOf("</li>", out.indexOf(sku)));
    expect(item).toContain("grid-cols-[2.25rem_minmax(0,1fr)]");
    expect(item).toContain("sm:flex");
    expect(item).toMatch(/wrap-anywhere.*ABC.*col-span-full.*×/s);
  });

  it("shows a line's visible properties under the variant and folds its underscore properties into a details element", async () => {
    lines = [line({ attributes: props })];
    const out = await render();
    const item = out.slice(out.indexOf(">Tee<"), out.indexOf("</li>", out.indexOf(">Tee<")));
    expect(item).toMatch(/Large<\/span>[\s\S]*Character:[\s\S]*Conrad &lt;b&gt;/);
    expect(item).toMatch(/<details[^>]*><summary[^>]*>2 internal properties<\/summary>[\s\S]*_avatarId:[\s\S]*av_1[\s\S]*_storyTemplateId:[\s\S]*tpl_9[\s\S]*<\/details>/);
    expect(item).not.toContain("Blank");
  });

  it("keeps a shipped line's properties on its fulfilment card", async () => {
    lines = [line({ attributes: props })];
    fulfillments = [{ id: "f1", status: "success", tracking: { company: "UPS", number: "1Z1", url: null }, notifyCustomer: false, created: "2026-12-02T10:00:00Z", cancelledAt: null, lines: [{ orderLineId: "l1", quantity: 2 }] }];
    const out = await render();
    const card = out.slice(out.indexOf('data-testid="fulfillment-card"'), out.indexOf("</section>", out.indexOf('data-testid="fulfillment-card"')));
    expect(card).toMatch(/Character:[\s\S]*Conrad &lt;b&gt;/);
    expect(card).toContain("2 internal properties");
  });

  it("hides the Default Title badge on a single-variant product", async () => {
    lines = [line({ variantTitle: "Default Title" })];
    const out = await render();
    expect(out).not.toContain("Default Title");
  });

  it("lists the order's attributes in an Additional details card, underscore keys folded the same way", async () => {
    orderAttributes = [{ key: "environment", value: "pilot" }, { key: "userEmail", value: "ada@example.com" }, { key: "_analytics_session_id", value: "s_42" }];
    const out = await render();
    const card = out.slice(out.indexOf("Additional details"), out.indexOf("Customer</h2>"));
    expect(card).toMatch(/environment[\s\S]*pilot[\s\S]*userEmail[\s\S]*ada@example.com/);
    expect(card).toMatch(/<details[^>]*><summary[^>]*>1 internal property<\/summary>[\s\S]*_analytics_session_id[\s\S]*s_42/);
  });

  it("shows no properties, details element or Additional details card when there is nothing to show", async () => {
    const out = await render();
    expect(out).not.toContain("Additional details");
    expect(out).not.toContain("internal propert");
  });
});

describe("order page line images", () => {
  afterEach(() => { lines = [line()]; source = null; });

  it.each([null, "shopify"] as const)("shows linked product thumbnails and empty placeholders for source %s", async (orderSource) => {
    source = orderSource;
    const localImage = "36cd208d-732d-4f84-8321-1fa023e115fd/4c1aaea2-97f9-4e54-9cd6-82edbc8e29db.png";
    const remoteImage = `https://res.cloudinary.com/demo/image/upload/v1/shop/media/${localImage}`;
    lines = [
      line({ id: "l1", productId: "p1", productTitle: "Tee", imageUrl: `http://engine.test/media/${localImage}` }),
      line({ id: "l2", productId: "p2", productTitle: "Hat", imageUrl: remoteImage }),
      line({ id: "l3", productId: "p3", productTitle: "Socks", imageUrl: null }),
      line({ id: "l4", productTitle: "Custom gift wrap" }),
    ];

    const out = await render();
    const row = (title: string) => out.slice(out.lastIndexOf("<li", out.indexOf(`>${title}<`)), out.indexOf("</li>", out.indexOf(`>${title}<`)));
    expect(row("Tee")).toContain(`<img src="/api/media/${localImage}" alt="Tee"`);
    expect(row("Hat")).toContain(`<img src="${remoteImage}" alt="Hat"`);
    for (const title of ["Socks", "Custom gift wrap"]) {
      expect(row(title)).not.toContain("<img");
      expect(row(title)).toMatch(/<span[^>]*aria-hidden="true"[^>]*><\/span>/);
    }
  });
});

// Pilot QA, order #1014: a cancelled order read Unfulfilled with a Mark as fulfilled button while its fulfillment order card said Cancelled.
describe("order page, a cancelled order", () => {
  afterEach(() => { orderStatus = "open"; lines = [line()]; fulfillments = []; });

  it("shows a red Cancelled fulfillment state in the header and the items card, and offers no Mark as fulfilled", async () => {
    orderStatus = "cancelled";
    const out = await render();
    expect(out).toContain(">Cancelled<");
    expect(out).not.toContain(">Unfulfilled<");
    expect(out).not.toContain("Mark as fulfilled");
    expect(out).not.toContain('id="fulfill"');
  });

  it("keeps Unfulfilled and Mark as fulfilled on an open order", async () => {
    const out = await render();
    expect(out).toContain(">Unfulfilled<");
    expect(out).toContain("Mark as fulfilled");
    expect(out).not.toContain(">Cancelled<");
  });
});

describe("Existing order warnings and phone navigation", () => {
  const edit = { changes: [], created: "2026-12-09T00:00:00Z", balanceMinor: "-350", by: "Store owner" };

  beforeEach(() => {
    vi.mocked(engineOrgFetch).mockClear();
    lines = [line()];
    fulfillments = [];
    orderStatus = "open";
    source = null;
  });
  afterEach(() => { summary = {}; details = {}; scheduleError = null; });

  it("keeps shipping and taxes on the same basis as the original and edited totals", async () => {
    summary = { currentTotalMinor: "2250", currentShippingMinor: "200", currentTaxMinor: "50" };
    details = { edits: [edit] };
    const out = await render();
    expect(out).toContain("Original shipping");
    expect(out).toContain("Original taxes</dt><dd>$0.00");
    expect(out).toContain("Original total</dt><dd>$20.00");
    expect(out).toContain("Shipping after edits</dt><dd>$2.00");
    expect(out).toContain("Taxes after edits</dt><dd>$0.50");
    expect(out).toContain("Current order total</dt><dd>$22.50");
    expect(out).toContain("Paid</dt><dd>$20.00");
  });

  it("does not infer an order total from an edit balance or a pending refund", async () => {
    summary = { amountRefundableByEditMinor: "350", currentShippingMinor: "0" };
    details = { edits: [edit] };
    const out = await render();
    expect(out).toContain("Original total</dt><dd>$20.00");
    expect(out).toContain("Current order total</dt><dd>Unavailable");
    expect(out).toContain("Amount to refund: $3.50");
    expect(out).not.toContain("Current order total</dt><dd>$16.50");
  });

  it("shows a fully refunded item with a zero current total in yen", async () => {
    summary = { currency: "JPY", currentTotalMinor: "0", totals: {
      subtotalMinor: "2000", discountMinor: "0", shippingMinor: "0", taxMinor: "0",
      totalMinor: "2000", capturedMinor: "2000", refundedMinor: "2000",
    } };
    const out = await render();
    expect(out).toContain("Original total</dt><dd>¥2,000");
    expect(out).toContain("Current order total</dt><dd>¥0");
    expect(out).toContain("Net payment</dt><dd>¥0");
    expect(out).not.toContain("¥0.00");
  });

  it("leaves the total supplied on a historical import intact without rebuilding it from the visible charges", async () => {
    source = "shopify";
    summary = { totals: {
      subtotalMinor: "2000", discountMinor: "0", shippingMinor: "0", taxMinor: "0",
      totalMinor: "2099", capturedMinor: "2099", refundedMinor: "0",
    } };
    const out = await render();
    expect(out).toContain("Total</dt><dd>$20.99");
    expect(out).not.toContain("Current order total");
    expect(out).toContain("This imported order is read-only.");
  });

  it("makes the edit balance visible before items and keeps local payment, history and customer destinations", async () => {
    summary = { amountRefundableByEditMinor: "350" };
    details = { edits: [edit] };
    const out = await render();
    expect(out).toContain("Refund due from edit.");
    expect(out.indexOf("Refund due from edit.")).toBeLessThan(out.indexOf(">Tee<"));
    expect(out).toContain("Amount to refund: $3.50");
    for (const anchor of ["order-payment", "order-history", "order-customer"]) {
      expect(out.split(`href="#${anchor}"`)).toHaveLength(2);
      expect(out.split(`id="${anchor}"`)).toHaveLength(2);
    }
    expect(out).toContain('aria-label="Order details"');
    expect(out).toContain("min-h-11");
    expect(vi.mocked(engineOrgFetch).mock.calls.map(([, path]) => path)).not.toContain("/orders/ord-1/payment-schedules");
  });

  it("puts an unsettled refund ahead of an edit balance and preserves the existing pending figure", async () => {
    summary = { amountRefundableByEditMinor: "350" };
    details = { edits: [edit], refunds: [{ status: "pending", amountMinor: "125", created: "2026-12-10T00:00:00Z" }] };
    const out = await render();
    expect(out).toContain("Check whether it settles");
    expect(out).not.toContain("Refund due from edit.");
    expect(out).toContain("Not settled yet, and not counted as refunded");
    expect(out).toContain("-$1.25");
    expect(out).not.toContain("send it back");
  });

  it.each([401, 403, 503])("limits schedule warnings to eligible readers after HTTP %i", async status => {
    summary = { financialStatus: "partially_paid" };
    scheduleError = status;
    const out = await render();
    expect(out.includes("Payment schedule unavailable.")).toBe(status === 503);
    expect(out).not.toContain("Private schedule error");
    expect(vi.mocked(engineOrgFetch).mock.calls.filter(([, path]) => path.endsWith("/payment-schedules"))).toHaveLength(1);
  });

  it("preserves the existing part-paid schedule and amount when available", async () => {
    summary = { financialStatus: "partially_paid" };
    const out = await render();
    expect(out).not.toContain("Payment schedule unavailable.");
    expect(out).toContain('data-testid="remaining-balance">$10.00');
  });

  it("shows the engine restriction even when no return link is offered", async () => {
    details = { fence: { edits: null, unitRefunds: "Refund an amount instead." } };
    const out = await render();
    expect(out).toContain("Item refunds and returns unavailable. Refund an amount instead.");
    expect(out).not.toContain('href="/orders/ord-1/return"');
    expect(out).toContain('href="/orders/ord-1/refund"');
  });

  it("combines the same tax review reason and keeps imported orders read-only", async () => {
    details = { edits: [edit], fence: { edits: "Tax review required.", unitRefunds: "Tax review required." } };
    const out = await render();
    expect(out).toContain("Tax review needed.");
    expect(out).toContain("Editing, item refunds and returns are unavailable");
    summary = { source: "shopify", amountRefundableByEditMinor: "350" };
    const imported = await render();
    expect(imported).toContain("This imported order is read-only.");
    expect(imported).not.toContain("Refund due from edit.");
    expect(imported).not.toContain('href="/orders/ord-1/refund"');
  });
});
