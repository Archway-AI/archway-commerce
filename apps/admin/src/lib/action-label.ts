// Plain-language names for the engine's action codes (cm.<area>.<verb>), so no merchant screen shows a code.
const KNOWN: Record<string, string> = {
  "cm.tax.set_mode": "Change tax mode",
  "cm.giftcard.reissue_code": "Reissue a gift card code",
  "cm.payment.refund": "Refund a payment",
  "cm.price.set": "Change a price",
  "cm.inventory.set": "Set inventory quantity",
  "cm.order.comment_add": "Comment on an order",
  "cm.orders.capture": "Capture payment",
  "cm.orders.void": "Void authorization",
  "cm.order.cancel": "Cancel an order",
  "cm.order.edit": "Edit an order",
  "cm.approval.close": "End a request that Base holds",
  "cm.key.mint": "Create a key",
  "cm.key.revoke": "Revoke a key",
  "cm.key.scope_grant": "Grant key access",
  "cm.key.access_set": "Change staff access",
  "cm.staff_preference.set": "Save a preference",
  "cm.staff_preference.delete": "Delete a preference",
  "cm.brand.set": "Update store details",
};
const VERBS: Record<string, string> = { create: "Create", update: "Update", delete: "Delete", set: "Set", add: "Add", remove: "Remove", complete: "Complete", cancel: "Cancel", approve: "Approve", configure: "Configure", resync: "Resync" };
const words = (s: string) => s.replace(/_/g, " ");

export function actionLabel(code: string): string {
  if (KNOWN[code]) return KNOWN[code]!;
  const [, area = "", verb = ""] = code.split(".");
  if (!area) return code;
  const v = VERBS[verb] ?? words(verb).replace(/^./, (c) => c.toUpperCase());
  return `${v} ${words(area)}`.trim();
}
