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
import type { Context, Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { WriteError, refusalBody, uuid } from "../admin/input.ts";
import { exportReportCsv, REPORT_CATALOG } from "./catalog.ts";
import { analyticsOverview, parseOverviewParams } from "./overview.ts";
import {
  averageOrderValue,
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
      const fmt = c.req.query("format");
      if (fmt === "csv") return handleCsv(slug)(c);
      if (fmt !== undefined && fmt !== "" && fmt !== "json") {
        return c.json(refusalBody(new WriteError(400, "format must be json or csv")), 400);
      }
      return read((_db, orgId, ctx) => runJson(orgId, ctx))(c);
    });
  };

  const rangeFor = async (orgId: string, c: Context) => {
    const { timezone } = await shopMeta(db, orgId);
    return parseRange(q(c), timezone);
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
    const { timezone } = await shopMeta(db, orgId);
    return analyticsOverview(db, orgId, parseOverviewParams(q(c), timezone));
  }));

  reportRoute("sales", async (orgId, c) => salesOverTime(db, orgId, await rangeFor(orgId, c)));
  reportRoute("sales-over-time", async (orgId, c) => salesOverTimeSemantic(db, orgId, await rangeFor(orgId, c)));
  reportRoute("sales-by-product", async (orgId, c) => salesByProduct(db, orgId, await rangeFor(orgId, c), "product"));
  reportRoute("sales-by-variant", async (orgId, c) => salesByProduct(db, orgId, await rangeFor(orgId, c), "variant"));
  reportRoute("sales-by-discount", async (orgId, c) => salesByDiscount(db, orgId, await rangeFor(orgId, c)));
  reportRoute("sales-by-channel", async (orgId, c) => salesByChannel(db, orgId, await rangeFor(orgId, c)));
  reportRoute("orders", async (orgId, c) => ordersOverTime(db, orgId, await rangeFor(orgId, c)));
  reportRoute("orders-over-time", async (orgId, c) => ordersOverTimeSemantic(db, orgId, await rangeFor(orgId, c)));
  reportRoute("average-order-value", async (orgId, c) => averageOrderValue(db, orgId, await rangeFor(orgId, c)));
  reportRoute("returning-customer-rate", async (orgId, c) => returningCustomerRate(db, orgId, await rangeFor(orgId, c)));
  reportRoute("sessions", async (orgId, c) => sessionsOverTime(db, orgId, await rangeFor(orgId, c)));
  reportRoute("inventory", async (orgId, c) => inventoryOnHand(db, orgId, { locationId: c.req.query("locationId") ? uuid(c.req.query("locationId"), "locationId") : undefined }));
  reportRoute("inventory-value", async (orgId, c) => inventoryOnHand(db, orgId, { locationId: c.req.query("locationId") ? uuid(c.req.query("locationId"), "locationId") : undefined }));
  reportRoute("low-stock", async (orgId) => lowStock(db, orgId));
}
