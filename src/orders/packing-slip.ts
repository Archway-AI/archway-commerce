// What a packing slip prints: who it is for, where it goes, what is left to put in the box. Read-only; the admin app draws the page.
// A line shows what is still to ship (the quantity after edits, less what is fulfilled), so a second parcel's slip lists only what is left.
import { eq } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { shops } from "../db/schema.ts";
import { getOrder } from "./queries.ts";

export async function packingSlip(db: Queryable, orgId: string, ref: string) {
  const [d, [shop]] = await Promise.all([getOrder(db, orgId, ref), db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, orgId))]);
  const o = d.order;
  return {
    packingSlip: {
      shopName: shop?.name ?? "", orderNumber: o.number, name: `#${o.number}`, placedAt: o.placedAt, email: o.email, phone: o.phone,
      shippingAddress: o.shippingAddress, shippingMethod: o.shippingMethod, note: o.note, status: o.status,
      lines: d.lines
        .filter((l) => l.requiresShipping && l.quantity - l.fulfilledQuantity > 0)
        .map((l) => ({ orderLineId: l.id, title: l.productTitle, variantTitle: l.variantTitle, sku: l.sku, quantity: l.quantity - l.fulfilledQuantity })),
    },
  };
}
