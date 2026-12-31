// The order page for an order placed at checkout, as the engine returns it: the customer's address, the fulfilment on the timeline, the notice choice.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";

// Expose menu contents in the static render (the browser mounts them in a portal).
vi.mock("../../src/components/ui/dropdown-menu.tsx", async original => {
  const actual = await original<typeof import("../../src/components/ui/dropdown-menu.tsx")>();
  const inline = ({ children }: { children: React.ReactNode }) => children;
  return { ...actual, DropdownMenu: inline, DropdownMenuContent: inline, DropdownMenuItem: inline, DropdownMenuTrigger: inline };
});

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
let taxReview = false;
let restricted = false;
let fulfillments: unknown[] = [];
type Attribute = { key: string; value: string };
const line = (over: Record<string, unknown> = {}) => ({ id: "l1", productId: null, variantId: null, productTitle: "Tee", variantTitle: "Large", sku: null, quantity: 2, unitPriceMinor: "1000", discountMinor: "0", taxMinor: "0", requiresShipping: true, attributes: [] as Attribute[], ...over });
let lines = [line()];
let metafields: { id: string; namespace: string; key: string; value: string }[] = [];
let metafieldError: number | null = null;
let orderAttributes: Attribute[] = [];
let source: "shopify" | null = null;
let orderStatus: "open" | "cancelled" = "open";

vi.mock("../../src/lib/engine.ts", () => ({
  engineOrgFetch: vi.fn(async (_s: unknown, path: string) => {
    if (path.startsWith("/orders/ord-1/comments")) return { ok: true, status: 200, data: { comments: [] } };
    if (path.startsWith("/orders/ord-1")) {
      return {
        ok: true, status: 200,
        data: {
          order: {
            id: "ord-1", number: 1001, legacyId: "1", placedAt: "2026-12-01T12:00:00Z", updatedAt: "2026-12-01T12:00:00Z", created: "2026-12-01T12:00:00Z",
            email, phone: null, customerName: "Ada Lovelace", currency: "USD", stripeAmountTotalMinor: "2000", status: orderStatus, financialStatus: "paid",
            amountRefundableByEditMinor: restricted ? "300" : "0",
            fulfillmentStatus: fulfillments.length ? "fulfilled" : "unfulfilled", attentionReason: null, hold: restricted ? { reason: "Duplicate payment", resolution: null } : null, tags: [], note: null, attributes: orderAttributes,
            shippingAddress: address, billingAddress: { ...address, provinceCode: null, phone: null }, shippingMethod: null, version: 3, source,
            totals: { subtotalMinor: "2000", discountMinor: "0", shippingMinor: "0", taxMinor: "0", totalMinor: "2000", capturedMinor: "2000", refundedMinor: "0" },
            stripe: { checkoutSessionId: null, paymentIntentId: null, chargeId: null },
          },
          fence: taxReview ? { edits: "Tax review required.", unitRefunds: "Tax review required." } : restricted ? { edits: "Check tax first.", unitRefunds: "Review tax totals." } : undefined,
          lines,
          discounts: [], paymentTransactions: [], refunds: [], customer: null, edits: [], fulfillments,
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

import { engineOrgFetch } from "../../src/lib/engine.ts";
import OrderDetailPage from "../../src/app/(admin)/orders/[id]/page.tsx";

const render = async () => {
  const element = await OrderDetailPage({ params: Promise.resolve({ id: "ord-1" }) });
  return renderToStaticMarkup(createElement(TooltipProvider, null, element));
};
const addressHtml = (out: string, heading: string) => out.slice(out.indexOf(heading), out.indexOf("</address>", out.indexOf(heading)));

describe("order-scoped reads", () => {
  beforeEach(() => { vi.mocked(engineOrgFetch).mockClear(); });
  afterEach(() => { metafields = []; metafieldError = null; });

  it("puts the paid total and destination before shipping on small screens", async () => {
    expect(await render()).toMatch(/Tee.*Total, paid.*1 Main St.*Mark as shipped/s);
  });

  it("opens a private printable invoice beside the packing slip", async () => {
    const out = await render();
    expect(out).toContain(">Print</button>");
    expect(out).toContain('href="/api/packing-slips?document=invoice&amp;orders=1001" target="_blank" rel="noreferrer">Print invoice</a>');
    expect(out).toContain('href="/api/packing-slips?orders=1001&amp;fromOrder=1" target="_blank" rel="noreferrer">Print packing slip</a>');
  });

  it("requests only the first 50 contracts for this order and hides empty metafields", async () => {
    const out = await render();
    const paths = vi.mocked(engineOrgFetch).mock.calls.map(([, path]) => path);
    expect(paths.filter(path => path.startsWith("/subscription-contracts"))).toEqual(["/subscription-contracts?originOrderId=ord-1&limit=50"]);
    expect(paths).toContain("/metafields?ownerType=ORDER&ownerId=ord-1");
    expect(out).not.toContain('data-testid="order-metafields"');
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
  const card = (out: string) => out.slice(out.indexOf('data-testid="order-conversion-summary"'), out.indexOf("</details>", out.indexOf('data-testid="order-conversion-summary"')));

  it("hides empty attribution", async () => {
    expect(await render()).not.toContain("order-conversion-summary");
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
    const shipping = addressHtml(out, "Ship to");
    for (const line of ["Ada Lovelace", "1 Main St", "Apt 2", "Toronto, ON M5V 1A1", "Canada", "+14165550100"]) expect(shipping).toContain(line);
    expect(out).toContain('href="#billing-address"');
    const billing = addressHtml(out, 'id="billing-address"');
    expect(billing).toContain("Billing address");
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
    expect(item).toMatch(/wrap-anywhere.*ABC.*col-span-full.*title="\$10.00 each".*>2<.*\$20.00/s);
  });

  it("shows a line's visible properties under the variant and folds its underscore properties into a details element", async () => {
    lines = [line({ attributes: props })];
    const out = await render();
    const item = out.slice(out.indexOf(">Tee<"), out.indexOf("</li>", out.indexOf(">Tee<")));
    expect(item).toMatch(/Large<span class="sm:hidden">, 2<\/span><\/span>[\s\S]*Character:[\s\S]*Conrad &lt;b&gt;/);
    expect(item).toMatch(/<details[^>]*><summary[^>]*>.*2 internal properties.*<\/summary>[\s\S]*_avatarId:[\s\S]*av_1[\s\S]*_storyTemplateId:[\s\S]*tpl_9[\s\S]*<\/details>/);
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
    const card = out.slice(out.indexOf("Additional details"), out.indexOf("</details>", out.indexOf("Additional details")) + "</details>".length);
    expect(card).toMatch(/environment[\s\S]*pilot[\s\S]*userEmail[\s\S]*ada@example.com/);
    expect(card).toMatch(/<details[^>]*><summary[^>]*>.*1 internal property.*<\/summary>[\s\S]*_analytics_session_id[\s\S]*s_42/);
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

// Pilot QA, order #1014: a cancelled order read Unfulfilled with a Mark as shipped button while its fulfillment order card said Cancelled.
describe("order page, a cancelled order", () => {
  afterEach(() => { orderStatus = "open"; lines = [line()]; fulfillments = []; });

  it("shows a red Cancelled fulfillment state in the header and the items card, and offers no Mark as shipped", async () => {
    orderStatus = "cancelled";
    const out = await render();
    expect(out).toContain(">Cancelled<");
    expect(out).not.toContain(">Unfulfilled<");
    expect(out).not.toContain("Mark as shipped");
    expect(out).not.toContain('id="fulfill"');
  });

  it("shows To ship once with Mark as shipped on an open order", async () => {
    const out = await render();
    expect(out).toContain(">To ship<");
    expect(out).not.toContain(">Unfulfilled<");
    expect(out).toContain("Mark as shipped");
    expect(out).toContain('id="order-tags"');
    expect(out).toMatch(/data-archway-menu-actions="[^"]*cm.order.update/);
    expect(out.indexOf(">Customer<")).toBeLessThan(out.indexOf(">Notes<"));
    expect(out).not.toContain(">Cancelled<");
  });
});

it("states both tax restrictions and separates hold cancellation from refunding", async () => {
  restricted = true;
  try {
    const html = await render();
    for (const fact of ["Refund due from edit", "Refund balance", "Check tax first.", "Review tax totals.", "Duplicate payment", "Order on hold", "Review hold"]) expect(html).toContain(fact);
  } finally { restricted = false; }
});

it("keeps amount refunds available during item tax review", async () => {
  taxReview = true;
  try {
    const html = await render();
    expect(html).toContain("Editing, item refunds and returns are unavailable");
    expect(html).toMatch(/data-archway-menu-actions="[^"]*cm.payment.refund/);
  } finally { taxReview = false; }
});
