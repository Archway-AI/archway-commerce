// Operator commands use the same active shop, mode check and payment port as HTTP requests.
import { eq, isNull, and } from "drizzle-orm";
import type { Db } from "../../src/db/client.ts";
import { shops } from "../../src/db/schema.ts";
import { assertStripeKeyAllowed } from "../../src/checkout/config.ts";
import type { Payments } from "../../src/shop/payments.ts";
import { paymentsFor } from "../../src/shop/payments.ts";
import { loadShopSettings, withShopSettings } from "../../src/shop/settings.ts";

export async function withShopPayments<T>(db: Db, orgId: string, run: (payments: Payments) => Promise<T>): Promise<T> {
  const [shop] = await db.select({ orgId: shops.orgId }).from(shops).where(and(eq(shops.orgId, orgId), isNull(shops.disabledAt)));
  if (!shop) throw new Error("Unknown or disabled shop");
  const settings = await loadShopSettings(db, shop.orgId);
  assertStripeKeyAllowed(settings.stripe.secretKey, process.env);
  return withShopSettings(shop.orgId, settings, () => run(paymentsFor(shop.orgId)));
}
