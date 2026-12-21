// A product's activity: the engine's GET /products/:productId/activity rows, put into the words of the View activity dialog.
import { actionLabel } from "./action-label.ts";
import { formatMoney } from "./format.ts";

export type ActivityEventKind = "denied" | "requested" | "approved" | "rejected" | "executed" | "failed" | "expired" | "outcome_unknown" | "closed";

export type ProductActivityEvent = {
  id: string;
  at: string;
  event: ActivityEventKind;
  action: string;
  actor: { display: string; kind: "person" | "agent" | "app" };
  resource: { type: "product" | "variant"; id: string; title: string | null };
  fields: string[];
  price?: { fromMinor: number; toMinor: number };
  note: string | null;
};

type Tone = "neutral" | "warning" | "success" | "info" | "critical";

const OUTCOME: Record<ActivityEventKind, { label: string; tone: Tone }> = {
  executed: { label: "Saved", tone: "success" },
  failed: { label: "Failed", tone: "critical" },
  requested: { label: "Waiting for approval", tone: "warning" },
  approved: { label: "Approved", tone: "info" },
  rejected: { label: "Rejected", tone: "critical" },
  denied: { label: "Denied", tone: "critical" },
  expired: { label: "Expired", tone: "neutral" },
  outcome_unknown: { label: "Outcome unknown", tone: "warning" },
  closed: { label: "Closed", tone: "neutral" },
};

const ACTOR_TYPE: Record<ProductActivityEvent["actor"]["kind"], string> = { person: "Staff", agent: "Agent", app: "App" };

const ACTION: Record<string, string> = {
  "cm.product.create": "Created product",
  "cm.product.update": "Updated product",
  "cm.product.delete": "Deleted product",
  "cm.product.duplicate": "Duplicated product",
  "cm.product_media.set": "Changed media",
  "cm.product_options.set": "Changed options",
  "cm.product.bulk_status": "Changed status (bulk)",
  "cm.tags.bulk_update": "Changed tags (bulk)",
  "cm.variant.create": "Added variant",
  "cm.variant.update": "Updated variant",
  "cm.price.set": "Changed price",
  "cm.inventory.set": "Set quantity",
  "cm.inventory.set_threshold": "Set low-stock alert",
};

const FIELD: Record<string, string> = {
  descriptionHtml: "Description",
  priceMinor: "Price",
  compareAtPriceMinor: "Compare-at price",
  costMinor: "Cost",
  productType: "Type",
  categoryId: "Category",
  seoTitle: "SEO title",
  seoDescription: "SEO description",
  inventoryTracked: "Track quantity",
  inventoryPolicy: "Sell when out of stock",
  requiresShipping: "Physical product",
  weightGrams: "Weight",
  mediaId: "Image",
  sku: "SKU",
  barcode: "Barcode",
};

/** `compareAtPriceMinor` → "Compare at price", for a field the table above does not name. */
export function fieldLabel(field: string): string {
  if (FIELD[field]) return FIELD[field]!;
  const spaced = field.replace(/Minor$/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();
  return spaced.replace(/^./, (c) => c.toUpperCase());
}

export type ActivityRow = {
  id: string;
  at: string;
  who: string;
  actorType: string;
  what: string;
  resource: string;
  changes: string;
  outcome: { label: string; tone: Tone };
  note: string | null;
};

export function activityRow(e: ProductActivityEvent, currency: string): ActivityRow {
  const changes = e.price
    ? `Price ${formatMoney(e.price.fromMinor, currency)} → ${formatMoney(e.price.toMinor, currency)}`
    : e.fields.length ? e.fields.map(fieldLabel).join(", ") : "—";
  const name = e.resource.title?.trim() || (e.resource.type === "variant" ? "Variant" : "Product");
  return {
    id: e.id,
    at: e.at,
    who: e.actor.display,
    actorType: ACTOR_TYPE[e.actor.kind],
    what: ACTION[e.action] ?? actionLabel(e.action),
    resource: e.resource.type === "variant" ? `Variant: ${name}` : name,
    changes,
    outcome: OUTCOME[e.event] ?? { label: e.event, tone: "neutral" },
    note: e.note,
  };
}
