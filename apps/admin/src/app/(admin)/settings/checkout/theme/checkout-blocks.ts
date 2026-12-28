export const slots = {
  before_express_checkout: "Above express checkout",
  after_order_summary: "Under order summary",
  before_pay_button: "Above Pay now",
  thank_you_after_details: "Thank you · below details",
  order_status_after_details: "Order status · below details",
};
export type Slot = keyof typeof slots;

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
  | { type: "upsell_offer"; heading: string; variantIds: string[]; ctaLabel: string; customAttributes?: { key: string; value: string }[] }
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
  trust_grid: "Trust points",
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
    case "upsell_offer": return { type, heading: "", variantIds: [], ctaLabel: "Add" };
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

export function previewPage(slot: Slot) {
  if (slot === "thank_you_after_details") return "Thank you";
  if (slot === "order_status_after_details") return "Order status";
  return "Checkout";
}

export function trafficProblem(variants: readonly { weight: number }[]): string | null {
  if (variants.some(v => !Number.isInteger(v.weight) || v.weight < 1 || v.weight > 100)) {
    return "Use a whole percentage from 1 to 100 for each variant.";
  }
  const total = variants.reduce((sum, v) => sum + v.weight, 0);
  return total === 100 ? null : `Traffic totals ${total}%. Adjust the variants to total 100%.`;
}

/** The variant key identifies the assignment in the engine. Show what customers will see instead. */
export function variantOptions(versions: readonly Content[]) {
  const names = versions.map(content => {
    if (content.type === "control_holdout") return "Show nothing";
    const text = content.type === "trust_grid" ? content.items[0]?.title
      : "title" in content ? content.title
      : "heading" in content ? content.heading
      : "label" in content ? content.label
      : content.attribution;
    return text?.trim() || blockNames[content.type];
  });
  return names.map((name, index) => ({
    value: String(index),
    label: names.indexOf(name) === names.lastIndexOf(name) ? name : `${name} (${index + 1})`,
  }));
}

type Provider = { id: string; title: string; appUrl: string | null; installation: { grantedScopes: string[] } | null };

export function providerOptions(apps: Provider[]) {
  return apps.filter(app => app.appUrl && app.installation?.grantedScopes.some(scope => scope === "read_orders" || scope === "write_orders"))
    .map(app => ({ value: app.id, label: app.title }));
}
