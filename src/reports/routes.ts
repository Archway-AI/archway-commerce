// Admin reports, read-only JSON and CSV under /admin/v1/orgs/:orgId/reports.
// Reads are not governed actions (nothing changes). No SQL in route handlers; every route delegates to the single query layer.
//   GET .../reports                         report library catalog
//   GET .../reports/overview                Shopify-shaped analytics overview with comparison period and deltas
//   GET .../reports/sales[.csv]             v1 sales over time (?from&to&interval=day|week|month|total&timezone&format=csv)
//   GET .../reports/sales-over-time[.csv]   semantic-layer sales over time (shipping, units_sold)
//   GET .../reports/sales-by-product[.csv]  (and /sales-by-variant[.csv])
//   GET .../reports/sales-by-discount[.csv]
//   GET .../reports/sales-by-channel[.csv]
//   GET .../reports/orders[.csv]            v1 orders over time
//   GET .../reports/orders-over-time[.csv]  semantic-layer orders over time (units_sold)
//   GET .../reports/average-order-value[.csv]
//   GET .../reports/returning-customer-rate[.csv]
//   GET .../reports/sessions[.csv]
//   GET .../reports/inventory[.csv]         (and /inventory-value[.csv], ?locationId)
//   GET .../reports/low-stock[.csv]
//   GET .../reports/conversion-funnel[.csv], /profit-by-product[.csv], /inventory-sell-through[.csv]  (?from&to&timezone)
import type { Context, Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { WriteError, refusalBody, uuid } from "../admin/input.ts";
import { credentialOf } from "../governance/auth.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import { exportReportCsv, REPORT_CATALOG } from "./catalog.ts";
import { analyticsOverview, parseOverviewParams } from "./overview.ts";
import {
  averageOrderValue,
  conversionFunnel,
  customerCohorts,
  inventorySellThrough,
  profitByProduct,
  taxLiability,
  inventoryOnHand,
  lowStock,
  ordersOverTime,
  ordersOverTimeSemantic,
  parseRange,
  returningCustomerRate,
  salesByChannel,
  salesByDiscount,
  salesByProduct,
  salesOverTime,
  salesOverTimeSemantic,
  sessionsOverTime,
  shopMeta,
} from "./reports.ts";

const privateReports = new Set(["tax-liability"]);

export function registerReportRoutes(app: Hono, kit: AdminKit): void {
  const { db, org, read, id } = kit;
  const q = (c: Context) => (k: string) => c.req.query(k);

  const csvResponse = (filename: string, csv: string) =>
    new Response(csv, {
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
      },
    });

  const handleCsv = (slug: string) => async (c: Context) => {
    if (privateReports.has(slug) && !mayReadPersonalData(credentialOf(c))) {
      return c.json(refusalBody(new WriteError(403, "customer personal data needs the customer_pii scope on this key")), 403);
    }
    try {
      const orgId = id(c, "orgId");
      const { filename, csv } = await exportReportCsv(db, orgId, slug, q(c));
      return csvResponse(filename, csv);
    } catch (error) {
      if (error instanceof WriteError) return c.json(refusalBody(error), error.status);
      throw error;
    }
  };

  /** Registers both JSON (or `?format=csv`) and explicit `.csv` endpoints for a report slug. */
  const reportRoute = (slug: string, runJson: (orgId: string, c: Context) => Promise<unknown>) => {
    app.get(`${org}/reports/${slug}.csv`, handleCsv(slug));
    app.get(`${org}/reports/${slug}`, async (c) => {
      if (privateReports.has(slug) && !mayReadPersonalData(credentialOf(c))) {
        return c.json(refusalBody(new WriteError(403, "customer personal data needs the customer_pii scope on this key")), 403);
      }
      const fmt = c.req.query("format");
      if (fmt === "csv") return handleCsv(slug)(c);
      if (fmt !== undefined && fmt !== "" && fmt !== "json") {
        return c.json(refusalBody(new WriteError(400, "format must be json or csv")), 400);
      }
      return read((_db, orgId, ctx) => runJson(orgId, ctx))(c);
    });
  };

  const metaRangeFor = async (orgId: string, c: Context) => {
    const meta = await shopMeta(db, orgId);
    return { meta, range: parseRange(q(c), meta.timezone) };
  };
  const rangeFor = async (orgId: string, c: Context) => {
    const rawTz = c.req.query("timezone");
    const defaultTz = rawTz ? "UTC" : (await shopMeta(db, orgId)).timezone;
    return parseRange(q(c), defaultTz);
  };

  app.get(`${org}/reports`, read(async (_db, orgId) => {
    const meta = await shopMeta(db, orgId);
    return {
      currency: meta.currency,
      timezone: meta.timezone,
      reports: REPORT_CATALOG,
    };
  }));

  app.get(`${org}/reports/overview`, read(async (_db, orgId, c) => {
    const meta = await shopMeta(db, orgId);
    return analyticsOverview(db, orgId, parseOverviewParams(q(c), meta.timezone), { meta });
  }));

  reportRoute("sales", async (orgId, c) => {
    const { meta, range } = await metaRangeFor(orgId, c);
    return salesOverTime(db, orgId, range, { currency: meta.currency });
  });
  reportRoute("sales-over-time", async (orgId, c) => {
    const { meta, range } = await metaRangeFor(orgId, c);
    return salesOverTimeSemantic(db, orgId, range, { currency: meta.currency });
  });
  reportRoute("sales-by-product", async (orgId, c) => {
    const { meta, range } = await metaRangeFor(orgId, c);
    return salesByProduct(db, orgId, range, "product", { currency: meta.currency });
  });
  reportRoute("sales-by-variant", async (orgId, c) => {
    const { meta, range } = await metaRangeFor(orgId, c);
    return salesByProduct(db, orgId, range, "variant", { currency: meta.currency });
  });
  reportRoute("sales-by-discount", async (orgId, c) => {
    const { meta, range } = await metaRangeFor(orgId, c);
    return salesByDiscount(db, orgId, range, { currency: meta.currency });
  });
  reportRoute("sales-by-channel", async (orgId, c) => {
    const { meta, range } = await metaRangeFor(orgId, c);
    return salesByChannel(db, orgId, range, { currency: meta.currency });
  });
  reportRoute("orders", async (orgId, c) => ordersOverTime(db, orgId, await rangeFor(orgId, c)));
  reportRoute("orders-over-time", async (orgId, c) => ordersOverTimeSemantic(db, orgId, await rangeFor(orgId, c)));
  reportRoute("average-order-value", async (orgId, c) => {
    const { meta, range } = await metaRangeFor(orgId, c);
    return averageOrderValue(db, orgId, range, { currency: meta.currency });
  });
  reportRoute("returning-customer-rate", async (orgId, c) => returningCustomerRate(db, orgId, await rangeFor(orgId, c)));
  reportRoute("customer-cohorts", async (orgId, c) => {
    const { meta, range } = await metaRangeFor(orgId, c);
    return customerCohorts(db, orgId, range, { currency: meta.currency });
  });
  reportRoute("tax-liability", async (orgId, c) => taxLiability(db, orgId, await rangeFor(orgId, c)));
  reportRoute("sessions", async (orgId, c) => sessionsOverTime(db, orgId, await rangeFor(orgId, c)));
  reportRoute("inventory", async (orgId, c) => inventoryOnHand(db, orgId, { locationId: c.req.query("locationId") ? uuid(c.req.query("locationId"), "locationId") : undefined }));
  reportRoute("inventory-value", async (orgId, c) => inventoryOnHand(db, orgId, { locationId: c.req.query("locationId") ? uuid(c.req.query("locationId"), "locationId") : undefined }));
  reportRoute("conversion-funnel", async (orgId, c) => conversionFunnel(db, orgId, await rangeFor(orgId, c)));
  reportRoute("profit-by-product", async (orgId, c) => {
    const { meta, range } = await metaRangeFor(orgId, c);
    return profitByProduct(db, orgId, range, { currency: meta.currency });
  });
  reportRoute("inventory-sell-through", async (orgId, c) => {
    const { meta, range } = await metaRangeFor(orgId, c);
    return inventorySellThrough(db, orgId, range, { currency: meta.currency });
  });
  reportRoute("low-stock", async (orgId) => lowStock(db, orgId));
}
