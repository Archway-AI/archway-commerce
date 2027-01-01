import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { allowedSlotsForBlock, moveBlock, newContent, upsellOfferModes, type CheckoutBlock } from "../../src/app/(admin)/settings/checkout/theme/checkout-blocks.ts";
import { Preview } from "../../src/app/(admin)/settings/checkout/theme/checkout-preview.tsx";
import { asValues, contrastIssue, themeBody } from "../../src/app/(admin)/settings/checkout/theme/theme-model.ts";
import { proxyPathProblem } from "../../src/lib/proxy-prefixes.ts";
import type { LegacyCheckoutTheme } from "../../src/lib/settings-types.ts";

const light: LegacyCheckoutTheme = {
  accentColor: "#0F766E", accentHoverColor: "#115E59", backgroundColor: "#FFFFFF", summaryPanelColor: "#F8F7F5",
  headerBackgroundColor: "#FFFFFF", headerTextColor: "#1C1917", logoUrl: null, logoMaxHeightPx: 40,
  borderRadiusPx: 6, fontFamily: "system", emailHeaderNote: null, emailFooterNote: "Thank you",
};
const draft = asValues(light);

it("retains old theme saves and sends typed values and the observed version on newer engines", () => {
  expect(themeBody(draft, 2, true)).toEqual({ ...light, expectedVersion: 2 });
  expect(themeBody(draft, 0)).not.toHaveProperty("logoWidthPx");
  expect(themeBody({
    ...draft, inputTransparent: "true", compactPolicyLinks: "false", logoMaxHeightPx: "80", logoWidthPx: "150",
    emailHeaderNote: "  Hello  ", headerLayout: "inline", logoAlignment: "center", cartLinkStyle: "icon",
  }, 3)).toMatchObject({
    expectedVersion: 3, inputTransparent: true, compactPolicyLinks: false, logoMaxHeightPx: 80, logoWidthPx: 150,
    emailHeaderNote: "Hello", headerLayout: "inline", logoAlignment: "center", cartLinkStyle: "icon", linkColor: light.accentColor,
  });
});

it("checks the effective input and visible header, including muted and summary text", () => {
  const poorInput = { ...draft, inputBackgroundColor: draft.textColor };
  expect(contrastIssue(poorInput)).toMatch(/input background/);
  expect(contrastIssue({ ...poorInput, inputTransparent: "true" })).toBeUndefined();
  const poorHeader = { ...draft, headerTextColor: draft.headerBackgroundColor };
  expect(contrastIssue(poorHeader)).toMatch(/Header/);
  expect(contrastIssue({ ...poorHeader, headerLayout: "inline" })).toBeUndefined();
  expect(contrastIssue({ ...draft, mutedTextColor: draft.backgroundColor })).toMatch(/Muted/);
  expect(contrastIssue({ ...draft, summaryPanelColor: draft.textColor })).toMatch(/summary/);
});

const rating: CheckoutBlock = {
  id: "rating", enabled: true, slot: "before_express_checkout", order: 0, type: "rating_banner", score: "4.5",
  label: "Customer reviews", starColor: "#FBBF24", maxStars: 5, starStyle: "stars", backgroundColor: "#164E45",
};
const grid: CheckoutBlock = {
  id: "trust", enabled: true, slot: "before_express_checkout", order: 1, type: "trust_grid", columns: 2,
  items: [
    { icon: "truck", title: "Delivery", subtitle: "Tracking included" },
    { icon: { url: "https://example.com/store.svg", alt: "Store icon" }, title: "Shop", subtitle: "Store pickup" },
  ],
};
const split: CheckoutBlock = {
  id: "split", enabled: true, slot: "before_pay_button", order: 2, experiment: { experimentId: "service", sourceApp: "static" },
  variants: [
    { variantKey: "control", weight: 30, block: { type: "control_holdout" } },
    { variantKey: "treatment", weight: 70, block: { type: "callout_banner", title: "Support", body: "Ask a question", tone: "info" } },
  ],
};
const quote: CheckoutBlock = {
  id: "quote", enabled: true, slot: "thank_you_after_details", order: 3, type: "quote_card", quote: "Helpful service", attribution: "Shopper",
};

const render = (options: Partial<Parameters<typeof Preview>[0]>) =>
  renderToStaticMarkup(createElement(Preview, { shopName: "Store", v: draft, ...options }));

it("reorders without changing identifiers or experiment metadata and immediately draws the chosen variant", () => {
  const reordered = moveBlock([rating, grid, split], 1, 0);
  expect(reordered).toEqual([{ ...grid, order: 0 }, { ...rating, order: 1 }, split]);
  const html = render({ blocks: reordered });
  expect(html.indexOf("Tracking included")).toBeLessThan(html.indexOf("Customer reviews"));
  expect(html).not.toContain("Ask a question");
  expect(render({ blocks: reordered, variants: { split: 1 } })).toContain("Ask a question");
  expect(render({ blocks: [split] })).toEqual(render({ blocks: [] }));
  expect(render({ blocks: [{ ...rating, enabled: false }] })).not.toContain("Customer reviews");
});

it("separates post-purchase slots and renders only plain text, validated colors and saved images", () => {
  const blocks: CheckoutBlock[] = [quote, { ...quote, id: "second", slot: "order_status_after_details", quote: "<strong>Test</strong>" }];
  expect(render({ blocks })).not.toContain("Helpful service");
  expect(render({ blocks, page: "Thank you" })).toContain("Helpful service");
  const status = render({ blocks, page: "Order status" });
  expect(status).not.toContain("Helpful service");
  expect(status).toContain("&lt;strong&gt;Test&lt;/strong&gt;");
  const html = render({ blocks: [grid, { ...rating, backgroundColor: "url(https://example.com)" }],
    v: { ...draft, logoUrl: "https://example.com/new.jpg" }, savedLogo: null });
  expect(html).not.toContain("https://example.com");
  const saved = render({ blocks: [grid], savedBlocks: [grid] });
  expect(saved).toContain("https://example.com/store.svg");
  expect(saved).toMatch(/referrerPolicy="no-referrer"/i);
});

it("keeps checkout blocks on the people-only GET and PUT routes", () => {
  for (const method of ["GET", "PUT"]) {
    expect(proxyPathProblem(["checkout-blocks"], method, "staff")).toBeNull();
    expect(proxyPathProblem(["checkout-blocks"], method, "agent")?.status).toBe(403);
  }
  expect(proxyPathProblem(["checkout-blocks"], "PATCH", "owner")?.status).toBe(403);
  expect(proxyPathProblem(["checkout-blocks", "other"], "GET", "owner")?.status).toBe(403);
});

it("supports upsell_offer mode selection and restricts one_click_order_amend to thank_you_after_details", () => {
  expect(Object.keys(upsellOfferModes)).toEqual(["new_checkout", "one_click_order_amend"]);
  const created = newContent("upsell_offer");
  expect(created).toMatchObject({ type: "upsell_offer", mode: "new_checkout" });

  const linkOffer: CheckoutBlock = {
    id: "offer-link", enabled: true, slot: "after_order_summary", order: 0,
    type: "upsell_offer", heading: "Add a filter pack", variantIds: ["1"], ctaLabel: "Add", mode: "new_checkout",
  };
  expect(allowedSlotsForBlock(linkOffer)).toEqual([
    "before_express_checkout",
    "after_order_summary",
    "before_pay_button",
    "thank_you_after_details",
  ]);

  const oneClickOffer: CheckoutBlock = {
    ...linkOffer,
    id: "offer-1click",
    slot: "thank_you_after_details",
    mode: "one_click_order_amend",
  };
  expect(allowedSlotsForBlock(oneClickOffer)).toEqual(["thank_you_after_details"]);
});
