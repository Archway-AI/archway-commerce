export const slots = {
  before_express_checkout: "Above express checkout",
  after_order_summary: "Below order summary",
  before_pay_button: "Above Pay now",
  thank_you_after_details: "Thank you · below details",
  order_status_after_details: "Order status · below details",
};
export type Slot = keyof typeof slots;

export const upsellOfferModes = {
  new_checkout: "Link to product (new checkout)",
  one_click_order_amend: "One-click order amend (Stripe)",
} as const;
export type UpsellOfferMode = keyof typeof upsellOfferModes;

export const iconNames = ["book", "shield-check", "truck", "sparkles", "star", "lock", "gift", "heart"] as const;
export type Highlight = {
  icon: typeof iconNames[number] | { url: string; alt: string };
  title: string;
  subtitle: string;
};
export type Content =
  | { type: "rating_banner"; score: string; maxStars: 5; starStyle: "trustpilot" | "stars"; starColor: string; label: string;
      backgroundColor: string; backgroundEndColor?: string; borderColor?: string; textColor?: string }
  | { type: "trust_grid"; columns: 1 | 2; items: Highlight[] }
  | { type: "callout_banner"; tone: "info" | "success" | "warning" | "neutral"; title: string; body: string }
  | { type: "quote_card"; quote: string; attribution: string }
  | { type: "upsell_offer"; heading: string; variantIds: string[]; ctaLabel: string; mode?: UpsellOfferMode | undefined; customAttributes?: { key: string; value: string }[] }
  | { type: "sms_opt_in"; heading: string; placeholder: string; defaultCountry: string; consentCopy: string; listKey: string; ctaLabel: string }
  | { type: "support_launcher"; label: string; supportUrl: string }
  | { type: "control_holdout" };

type Experiment = { experimentId: string; sourceApp?: string };
export type CheckoutBlock = { id: string; slot: Slot; order: number; enabled: boolean } & (
  | { source: "app"; appId: string; endpointUrl: string; timeoutMs: number; fallbackBlock?: Content | undefined }
  | (Content & { experiment?: Experiment & { variantKey: string } })
  | { experiment: Experiment; variants: { block: Content; variantKey: string; weight: number }[] }
);
export type BlocksResponse = { blocks: CheckoutBlock[]; version: number };
export const blockNames: Record<Content["type"], string> = {
  rating_banner: "Rating banner",
  trust_grid: "Trust grid",
  callout_banner: "Callout banner",
  quote_card: "Quote card",
  upsell_offer: "Product offer",
  sms_opt_in: "SMS sign-up",
  support_launcher: "Support link",
  control_holdout: "Control holdout",
};

export function newContent(type: Content["type"]): Content {
  switch (type) {
    case "rating_banner": return {
      type, score: "", maxStars: 5, starStyle: "stars", starColor: "#FBBF24", label: "", backgroundColor: "#164E45",
    };
    case "trust_grid": return { type, columns: 2, items: [
      { icon: "truck", title: "", subtitle: "" },
      { icon: "shield-check", title: "", subtitle: "" },
    ] };
    case "callout_banner": return { type, title: "", body: "", tone: "info" };
    case "quote_card": return { type, quote: "", attribution: "" };
    case "upsell_offer": return { type, heading: "", variantIds: [], ctaLabel: "Add", mode: "new_checkout" };
    case "sms_opt_in": return { type, heading: "", placeholder: "Mobile phone number", defaultCountry: "", consentCopy: "", listKey: "", ctaLabel: "Sign up" };
    case "support_launcher": return { type, label: "Need help?", supportUrl: "" };
    case "control_holdout": return { type };
  }
}

export function moveBlock(blocks: CheckoutBlock[], from: number, to: number): CheckoutBlock[] {
  const moved = blocks[from];
  if (!moved || !blocks[to] || from === to) return blocks;
  const next = blocks.toSpliced(from, 1).toSpliced(to, 0, moved);
  return next.map((block, order) => ({ ...block, order }));
}

export function allowedSlotsForBlock(block: CheckoutBlock): Slot[] {
  const contents = "variants" in block
    ? block.variants.map((v) => v.block)
    : "source" in block
      ? [block.fallbackBlock]
      : [block];
  return (Object.keys(slots) as Slot[]).filter((slot) => {
    if ("source" in block && slot === "order_status_after_details") return false;
    return contents.every((item) => {
      if (!item) return true;
      if (item.type === "support_launcher" || item.type === "sms_opt_in") return slot === "thank_you_after_details";
      if (item.type === "upsell_offer" && item.mode === "one_click_order_amend") return slot === "thank_you_after_details";
      return item.type !== "upsell_offer" || slot !== "order_status_after_details";
    });
  });
}

export function previewPage(slot: Slot) {
  if (slot === "thank_you_after_details") return "Thank you";
  if (slot === "order_status_after_details") return "Order status";
  return "Checkout";
}
