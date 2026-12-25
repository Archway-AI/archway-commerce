// Admin routes of pricing, under /admin/v1/orgs/:orgId: discounts, shipping zones and rates, scheduled prices, the tax mode, and what Stripe Tax says
// about the account. Each write is one governed action (src/governance/actions.ts): the route's planner checks the request and names the action, and
// the executor in pricing-executors.ts runs it in one transaction. Reads are open to the same callers and write nothing.
import type { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { scheduledPrices, variants } from "../db/schema.ts";
import { PAYMENTS_SHOP_CODE, paymentsShopMessage, servesShop } from "../ops/payments-shop.ts";
import { notConfigured } from "../tax/status.ts";
import type { TaxStatusPort } from "../tax/status.ts";
import { respondError } from "../http/errors.ts";
import { requireVersion } from "./catalog.ts";
import { required, uuid, WriteError } from "./input.ts";
import type { AdminKit } from "./kit.ts";
import { discountFilters } from "./list-filters.ts";
import { getDiscount, getTaxMode, listDiscounts, listScheduledPrices, listShipping } from "./pricing.ts";
import { discountInput, rateInput, scheduledPriceInput, taxModeInput, zoneInput } from "./pricing-input.ts";
import { codeIdsInput, codesInput, listRedeemCodes, REDEEM_CODE_HEADERS, redeemCodeRows } from "./redeem-codes.ts";
import { withOrg } from "../db/org-scope.ts";
import { csvLine } from "../importer/csv.ts";
import { limitArg, either } from "./paging.ts";

/** What a scheduled price's governed level is measured on: the price the variant sells at and the sale price the action creates, changes or removes. */
async function listPrice(db: Db, orgId: string, variantId: string): Promise<number> {
  const [row] = await db.select({ price: variants.priceMinor }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.id, variantId)));
  if (!row) throw new WriteError(404, "Variant not found");
  return Number(row.price);
}

export function registerPricingRoutes(app: Hono, kit: AdminKit, deps: { taxStatus?: TaxStatusPort; paymentsShop?: string }): void {
  const { db, org, write, read, id, version } = kit;

  const versioned = { allow: ["expectedVersion"] as const };

  app.get(`${org}/discounts`, read((db, orgId, c) => listDiscounts(db, orgId, discountFilters((key) => c.req.query(key)))));
  app.get(`${org}/discounts/:discountId`, read((db, orgId, c) => getDiscount(db, orgId, id(c, "discountId"))));
  app.post(`${org}/discounts`, write("cm.discount.create", async (_o, body) => { discountInput(body); return { body }; }));
  app.patch(`${org}/discounts/:discountId`, write("cm.discount.update", async (_o, body, c) => {
    discountInput(body, versioned);
    return { id: id(c, "discountId"), expectedVersion: version(c, body), body };
  }));
  app.delete(`${org}/discounts/:discountId`, write("cm.discount.delete", async (_o, body, c) => ({ id: id(c, "discountId"), expectedVersion: version(c, body) })));
  app.get(`${org}/discounts/:discountId/redeem-codes`, read((db, orgId, c) => {
    const after = either(c, "after", "cursor");
    return listRedeemCodes(db, orgId, id(c, "discountId"), { search: c.req.query("search"), limit: limitArg(c), after: after === undefined ? undefined : uuid(after, "cursor") });
  }));
  app.get(`${org}/discounts/:discountId/redeem-codes/export.csv`, async (c) => {
    try {
      const orgId = uuid(c.req.param("orgId"), "orgId");
      const discountId = id(c, "discountId");
      const rows = redeemCodeRows(db, orgId, discountId);
      const first = await rows.next(); // a missing discount is refused here, before any byte is sent
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(csvLine(REDEEM_CODE_HEADERS)));
          if (!first.done) controller.enqueue(encoder.encode(csvLine(first.value)));
        },
        // The body is read after the handler returns, outside the request's org scope: under forced RLS an unbound read sees no row.
        async pull(controller) {
          const next = await withOrg(orgId, () => rows.next());
          if (next.done) controller.close(); else controller.enqueue(encoder.encode(csvLine(next.value)));
        },
        async cancel() { await withOrg(orgId, () => rows.return(undefined)); },
      });
      return new Response(body, { headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="discount-${discountId}-codes.csv"`, "cache-control": "private, no-store" } });
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });
  app.post(`${org}/discounts/:discountId/redeem-codes`, write("cm.discount.redeem_codes_add", async (_o, body, c) => ({ id: id(c, "discountId"), codes: codesInput(body.codes) })));
  app.post(`${org}/discounts/:discountId/redeem-codes/delete`, write("cm.discount.redeem_codes_delete", async (_o, body, c) => ({ id: id(c, "discountId"), ids: codeIdsInput(body.ids) })));

  app.get(`${org}/shipping`, read((db, orgId) => listShipping(db, orgId)));
  app.post(`${org}/shipping/zones`, write("cm.shipping_zone.create", async (_o, body) => { zoneInput(body); return { body }; }));
  app.patch(`${org}/shipping/zones/:zoneId`, write("cm.shipping_zone.update", async (_o, body, c) => {
    zoneInput(body, versioned);
    return { id: id(c, "zoneId"), expectedVersion: version(c, body), body };
  }));
  app.delete(`${org}/shipping/zones/:zoneId`, write("cm.shipping_zone.delete", async (_o, body, c) => ({ id: id(c, "zoneId"), expectedVersion: version(c, body) })));
  app.post(`${org}/shipping/zones/:zoneId/rates`, write("cm.shipping_rate.create", async (_o, body, c) => {
    rateInput(body);
    return { zoneId: id(c, "zoneId"), body };
  }));
  // A pickup rate belongs to no zone: `zoneId` is null.
  app.post(`${org}/shipping/pickup-rates`, write("cm.shipping_rate.create", async (_o, body) => { rateInput(body); return { zoneId: null, body }; }));
  app.patch(`${org}/shipping/rates/:rateId`, write("cm.shipping_rate.update", async (_o, body, c) => {
    rateInput(body, versioned);
    return { id: id(c, "rateId"), expectedVersion: version(c, body), body };
  }));
  app.delete(`${org}/shipping/rates/:rateId`, write("cm.shipping_rate.delete", async (_o, body, c) => ({ id: id(c, "rateId"), expectedVersion: version(c, body) })));

  // A scheduled price is a sale. Its level is the depth of that sale, worked out as cm.price.set works out a change: `fromMinor` is the variant's price and
  // `toMinor` the sale price, and the policy compares the percentage with its limit (10 percent by default, governance/policy.ts). A stale version is refused
  // here, before the decision, so a write that raced a change is not judged against the wrong price.
  const rowOf = async (orgId: string, priceId: string, expected: number) => {
    const [row] = await db.select().from(scheduledPrices).where(and(eq(scheduledPrices.orgId, orgId), eq(scheduledPrices.id, priceId)));
    if (!row) throw new WriteError(404, "Scheduled price not found");
    requireVersion(expected, row.version);
    return row;
  };

  app.get(`${org}/scheduled-prices`, read((db, orgId, c) => listScheduledPrices(db, orgId, c.req.query("variantId") ? uuid(c.req.query("variantId"), "variantId") : undefined)));
  app.post(`${org}/variants/:variantId/scheduled-prices`, write("cm.scheduled_price.create", async (orgId, body, c) => {
    const patch = scheduledPriceInput(body);
    required(patch.startsAt, "startsAt");
    const variantId = id(c, "variantId");
    const toMinor = Number(required(patch.priceMinor, "priceMinor"));
    return { variantId, body, fromMinor: await listPrice(db, orgId, variantId), toMinor };
  }));
  app.patch(`${org}/scheduled-prices/:priceId`, write("cm.scheduled_price.update", async (orgId, body, c) => {
    const patch = scheduledPriceInput(body, versioned);
    const priceId = id(c, "priceId");
    const expected = version(c, body);
    const row = await rowOf(orgId, priceId, expected);
    const toMinor = Number(patch.priceMinor ?? row.priceMinor);
    return { id: priceId, expectedVersion: expected, body, fromMinor: await listPrice(db, orgId, row.variantId), toMinor };
  }));
  app.delete(`${org}/scheduled-prices/:priceId`, write("cm.scheduled_price.delete", async (orgId, body, c) => {
    const priceId = id(c, "priceId");
    const expected = version(c, body);
    const row = await rowOf(orgId, priceId, expected);
    return { id: priceId, expectedVersion: expected, fromMinor: await listPrice(db, orgId, row.variantId), toMinor: Number(row.priceMinor) };
  }));

  app.get(`${org}/tax`, read((db, orgId) => getTaxMode(db, orgId)));
  app.put(`${org}/tax`, write("cm.tax.set_mode", async (_o, body) => { taxModeInput(body); return { body }; }));
  // Read-only: what Stripe Tax says about the account (settings and registrations). Registrations are not edited here.
  app.get(`${org}/tax/stripe-status`, async (c) => {
    try {
      if (!servesShop(deps.paymentsShop, id(c, "orgId"))) return c.json({ error: paymentsShopMessage, code: PAYMENTS_SHOP_CODE }, 503);
      return c.json(await (deps.taxStatus ?? notConfigured).read());
    } catch (error) {
      const refused = respondError(c, error);
      if (refused) return refused;
      throw error;
    }
  });
}
