// Declarative report catalog and RFC 4180 CSV export built directly over the single reports query layer.
import { WriteError, uuid } from "../admin/input.ts";
import type { Db } from "../db/client.ts";
import { fractionDigits } from "../format.ts";
import { toCsv } from "../importer/csv.ts";
import { negateMinor } from "../money/money.ts";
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
  withReturnFees,
} from "./reports.ts";

export type ReportCategory = "Sales" | "Orders" | "Inventory" | "Customers" | "Behavior";

export type ReportDefinition = {
  slug: string;
  name: string;
  category: ReportCategory;
  description: string;
  featured: boolean;
  supportsDateRange: boolean;
  supportsInterval: boolean;
  supportsLocationFilter: boolean;
  endpoint: string;
  csvEndpoint: string;
  columns: readonly string[];
};

const cohortColumns = ["cohort_month", "currency", "customers", "first_order_revenue", "total_revenue", "ltv", "month_offset", "active_customers", "orders", "revenue", "retention_bps"];
const liabilityColumns = ["country_code", "province_code", "tax_provider", "currency", "taxes_included", "order_count", "gross_sales", "taxable_sales", "unclassified_sales", "basis_source", "shipping_tax", "gross_tax", "refunded_tax", "net_tax_liability", "effective_rate_bps"];

const funnelColumns = ["date", "sessions", "added_to_cart", "reached_checkout", "completed_orders", "add_to_cart_bps", "cart_to_checkout_bps", "checkout_to_purchase_bps", "conversion_bps"];
const profitColumns = ["product_title", "units_sold", "net_sales", "cost_recorded", "cogs", "gross_profit", "gross_margin_bps"];
const sellThroughColumns = ["product_title", "variant_title", "sku", "starting_inventory", "units_sold", "ending_inventory", "sell_through_bps", "avg_daily_units", "days_of_inventory_remaining"];

export const REPORT_CATALOG: readonly ReportDefinition[] = [
  {
    slug: "conversion-funnel",
    name: "Conversion funnel",
    category: "Behavior",
    description: "Sessions, sessions that added to cart, sessions that reached checkout and completed orders, with the drop-off between stages.",
    featured: false,
    supportsDateRange: true,
    supportsInterval: true,
    supportsLocationFilter: false,
    endpoint: "/reports/conversion-funnel",
    csvEndpoint: "/reports/conversion-funnel.csv",
    columns: funnelColumns,
  },
  {
    slug: "profit-by-product",
    name: "Profit by product",
    category: "Sales",
    description: "Net sales against cost of goods sold (variant cost), gross profit and gross margin per product. A product with an uncosted variant shows no profit.",
    featured: false,
    supportsDateRange: true,
    supportsInterval: false,
    supportsLocationFilter: false,
    endpoint: "/reports/profit-by-product",
    csvEndpoint: "/reports/profit-by-product.csv",
    columns: profitColumns,
  },
  {
    slug: "inventory-sell-through",
    name: "Inventory sell-through",
    category: "Inventory",
    description: "Units sold against the stock left: sell-through rate, average daily units and the days of inventory remaining at that pace.",
    featured: false,
    supportsDateRange: true,
    supportsInterval: false,
    supportsLocationFilter: false,
    endpoint: "/reports/inventory-sell-through",
    csvEndpoint: "/reports/inventory-sell-through.csv",
    columns: sellThroughColumns,
  },
  {
    slug: "sales-by-product",
    name: "Sales by product",
    category: "Sales",
    description: "Units sold, gross sales, discounts, returns, and net sales grouped by product.",
    featured: true,
    supportsDateRange: true,
    supportsInterval: false,
    supportsLocationFilter: false,
    endpoint: "/reports/sales-by-product",
    csvEndpoint: "/reports/sales-by-product.csv",
    columns: ["product_title", "orders", "quantity_ordered", "quantity_returned", "units_sold", "gross_sales", "discounts", "returns", "net_sales"],
  },
  {
    slug: "sales-over-time",
    name: "Sales over time",
    category: "Sales",
    description: "Orders, units sold, gross sales, discounts, returns, net sales, shipping, taxes, and total sales by period.",
    featured: true,
    supportsDateRange: true,
    supportsInterval: true,
    supportsLocationFilter: false,
    endpoint: "/reports/sales-over-time",
    csvEndpoint: "/reports/sales-over-time.csv",
    columns: ["date", "orders", "units_sold", "gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "total_sales"],
  },
  {
    slug: "sales-by-discount",
    name: "Sales by discount",
    category: "Sales",
    description: "Discount codes and automatic discounts ranked by total discount amount and attributed sales.",
    featured: true,
    supportsDateRange: true,
    supportsInterval: false,
    supportsLocationFilter: false,
    endpoint: "/reports/sales-by-discount",
    csvEndpoint: "/reports/sales-by-discount.csv",
    columns: ["code", "title", "kind", "method", "orders", "units_sold", "gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "total_sales"],
  },
  {
    slug: "orders-over-time",
    name: "Orders over time",
    category: "Orders",
    description: "Total recorded orders, active, cancelled, and paid orders with units sold over time.",
    featured: true,
    supportsDateRange: true,
    supportsInterval: true,
    supportsLocationFilter: false,
    endpoint: "/reports/orders-over-time",
    csvEndpoint: "/reports/orders-over-time.csv",
    columns: ["date", "orders", "active_orders", "cancelled_orders", "paid_orders", "units_sold"],
  },
  {
    slug: "inventory-value",
    name: "Inventory value",
    category: "Inventory",
    description: "On-hand, committed, reserved, available, and incoming stock valued at current variant price.",
    featured: true,
    supportsDateRange: false,
    supportsInterval: false,
    supportsLocationFilter: true,
    endpoint: "/reports/inventory-value",
    csvEndpoint: "/reports/inventory-value.csv",
    columns: ["product_title", "variant_title", "sku", "location", "price", "on_hand", "committed", "reserved", "available", "incoming", "inventory_value"],
  },
  {
    slug: "sales-by-channel",
    name: "Sales by channel",
    category: "Sales",
    description: "Sales breakdown across Online Store, Draft Orders, Subscriptions, and agent channels from order provenance.",
    featured: false,
    supportsDateRange: true,
    supportsInterval: false,
    supportsLocationFilter: false,
    endpoint: "/reports/sales-by-channel",
    csvEndpoint: "/reports/sales-by-channel.csv",
    columns: ["channel", "channel_type", "orders", "units_sold", "gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "total_sales"],
  },
  {
    slug: "sales-by-variant",
    name: "Sales by variant",
    category: "Sales",
    description: "Units sold and net sales per product variant and SKU.",
    featured: false,
    supportsDateRange: true,
    supportsInterval: false,
    supportsLocationFilter: false,
    endpoint: "/reports/sales-by-variant",
    csvEndpoint: "/reports/sales-by-variant.csv",
    columns: ["product_title", "variant_title", "sku", "orders", "quantity_ordered", "quantity_returned", "units_sold", "gross_sales", "discounts", "returns", "net_sales"],
  },
  {
    slug: "average-order-value",
    name: "Average order value",
    category: "Sales",
    description: "Total sales divided by sales orders over time.",
    featured: false,
    supportsDateRange: true,
    supportsInterval: true,
    supportsLocationFilter: false,
    endpoint: "/reports/average-order-value",
    csvEndpoint: "/reports/average-order-value.csv",
    columns: ["date", "orders", "total_sales", "average_order_value"],
  },
  {
    slug: "returning-customer-rate",
    name: "Returning customer rate",
    category: "Customers",
    description: "Share of ordering customers who have placed two or more non-cancelled orders.",
    featured: false,
    supportsDateRange: true,
    supportsInterval: true,
    supportsLocationFilter: false,
    endpoint: "/reports/returning-customer-rate",
    csvEndpoint: "/reports/returning-customer-rate.csv",
    columns: ["date", "customers", "returning_customers", "returning_customer_rate"],
  },
  {
    slug: "customer-cohorts",
    name: "Customer cohort retention",
    category: "Customers",
    description: "Monthly retention and gross order revenue by first purchase month, excluding gift cards.",
    featured: false,
    supportsDateRange: true,
    supportsInterval: false,
    supportsLocationFilter: false,
    endpoint: "/reports/customer-cohorts",
    csvEndpoint: "/reports/customer-cohorts.csv",
    columns: cohortColumns,
  },
  {
    slug: "tax-liability",
    name: "Tax liability",
    category: "Sales",
    description: "Taxable sales, gross tax, refunds and net liability by ship-to country and state or province.",
    featured: false,
    supportsDateRange: true,
    supportsInterval: false,
    supportsLocationFilter: false,
    endpoint: "/reports/tax-liability",
    csvEndpoint: "/reports/tax-liability.csv",
    columns: liabilityColumns,
  },
  {
    slug: "sessions",
    name: "Sessions over time",
    category: "Behavior",
    description: "Distinct browser session-days recorded by the storefront pixel collector.",
    featured: false,
    supportsDateRange: true,
    supportsInterval: true,
    supportsLocationFilter: false,
    endpoint: "/reports/sessions",
    csvEndpoint: "/reports/sessions.csv",
    columns: ["date", "sessions"],
  },
  {
    slug: "low-stock",
    name: "Low stock",
    category: "Inventory",
    description: "Variants currently at or below their configured low-stock threshold.",
    featured: false,
    supportsDateRange: false,
    supportsInterval: false,
    supportsLocationFilter: false,
    endpoint: "/reports/low-stock",
    csvEndpoint: "/reports/low-stock.csv",
    columns: ["product_title", "variant_title", "sku", "location", "available", "threshold", "incoming"],
  },
];

/** Exact decimal formatting of minor units in shop currency without float rounding errors. */
export function formatMinorDecimal(minor: number | bigint | string | null | undefined, currency: string | null): string {
  if (minor === null || minor === undefined) return "";
  const value = typeof minor === "bigint" ? minor : typeof minor === "string" ? BigInt(minor) : BigInt(Math.trunc(minor));
  const d = fractionDigits(currency ?? "USD");
  const neg = value < 0n;
  const abs = (neg ? negateMinor(value) : value).toString().padStart(d + 1, "0");
  const formatted = d === 0 ? abs : `${abs.slice(0, -d)}.${abs.slice(-d)}`;
  return neg ? `-${formatted}` : formatted;
}

export type QueryGetter = (name: string) => string | undefined;

export async function exportReportCsv(
  db: Db,
  orgId: string,
  slug: string,
  query: QueryGetter,
): Promise<{ filename: string; csv: string }> {
  const { timezone } = await shopMeta(db, orgId);
  const range = () => parseRange(query, timezone);
  const money = (v: number | bigint | string | null | undefined, cur: string | null) => formatMinorDecimal(v, cur);

  switch (slug) {
    case "sales":
    case "sales-over-time": {
      const data = await salesOverTimeSemantic(db, orgId, range());
      const cur = data.currency;
      const fees = data.totals.return_fees !== undefined;
      const csv = toCsv(
        withReturnFees(["date", "currency", "orders", "units_sold", "gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "total_sales"], data.totals),
        data.rows.map((r) => [
          r.date, cur, r.orders, r.units_sold,
          money(r.gross_sales, cur), money(r.discounts, cur), money(r.returns, cur),
          money(r.net_sales, cur), money(r.shipping, cur), money(r.taxes, cur), ...(fees ? [money(r.return_fees, cur)] : []), money(r.total_sales, cur),
        ]),
      );
      return { filename: "sales-over-time.csv", csv };
    }
    case "sales-by-product": {
      const data = await salesByProduct(db, orgId, range(), "product");
      const cur = data.currency;
      const csv = toCsv(
        ["product_title", "currency", "orders", "quantity_ordered", "quantity_returned", "units_sold", "gross_sales", "discounts", "returns", "net_sales"],
        data.rows.map((r) => [
          r.product_title, cur, r.orders, r.quantity_ordered, r.quantity_returned, r.units_sold,
          money(r.gross_sales, cur), money(r.discounts, cur), money(r.returns, cur), money(r.net_sales, cur),
        ]),
      );
      return { filename: "sales-by-product.csv", csv };
    }
    case "sales-by-variant": {
      const data = await salesByProduct(db, orgId, range(), "variant");
      const cur = data.currency;
      const csv = toCsv(
        ["product_title", "variant_title", "sku", "currency", "orders", "quantity_ordered", "quantity_returned", "units_sold", "gross_sales", "discounts", "returns", "net_sales"],
        data.rows.map((r) => [
          r.product_title, r.variant_title ?? "", r.sku ?? "", cur, r.orders, r.quantity_ordered, r.quantity_returned, r.units_sold,
          money(r.gross_sales, cur), money(r.discounts, cur), money(r.returns, cur), money(r.net_sales, cur),
        ]),
      );
      return { filename: "sales-by-variant.csv", csv };
    }
    case "sales-by-discount": {
      const data = await salesByDiscount(db, orgId, range());
      const cur = data.currency;
      const csv = toCsv(
        ["code", "title", "kind", "method", "currency", "orders", "units_sold", "gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "total_sales"],
        data.rows.map((r) => [
          r.code, r.title, r.kind, r.method, cur, r.orders, r.units_sold,
          money(r.gross_sales, cur), money(r.discounts, cur), money(r.returns, cur),
          money(r.net_sales, cur), money(r.shipping, cur), money(r.taxes, cur), money(r.total_sales, cur),
        ]),
      );
      return { filename: "sales-by-discount.csv", csv };
    }
    case "sales-by-channel": {
      const data = await salesByChannel(db, orgId, range());
      const cur = data.currency;
      const csv = toCsv(
        ["channel", "channel_type", "currency", "orders", "units_sold", "gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "total_sales"],
        data.rows.map((r) => [
          r.channel, r.channel_type, cur, r.orders, r.units_sold,
          money(r.gross_sales, cur), money(r.discounts, cur), money(r.returns, cur),
          money(r.net_sales, cur), money(r.shipping, cur), money(r.taxes, cur), money(r.total_sales, cur),
        ]),
      );
      return { filename: "sales-by-channel.csv", csv };
    }
    case "orders":
    case "orders-over-time": {
      const data = await ordersOverTimeSemantic(db, orgId, range());
      const csv = toCsv(
        ["date", "orders", "active_orders", "cancelled_orders", "paid_orders", "units_sold"],
        data.rows.map((r) => [r.date, r.orders, r.active_orders, r.cancelled_orders, r.paid_orders, r.units_sold]),
      );
      return { filename: "orders-over-time.csv", csv };
    }
    case "average-order-value": {
      const data = await averageOrderValue(db, orgId, range());
      const cur = data.currency;
      const csv = toCsv(
        ["date", "currency", "orders", "total_sales", "average_order_value"],
        data.rows.map((r) => [r.date, cur, r.orders, money(r.total_sales, cur), money(r.average_order_value, cur)]),
      );
      return { filename: "average-order-value.csv", csv };
    }
    case "returning-customer-rate": {
      const data = await returningCustomerRate(db, orgId, range());
      const csv = toCsv(
        ["date", "customers", "returning_customers", "returning_customer_rate"],
        data.rows.map((r) => [r.date, r.customers, r.returning_customers, r.returning_customer_rate ?? ""]),
      );
      return { filename: "returning-customer-rate.csv", csv };
    }
    case "customer-cohorts": {
      const { cohorts, currency } = await customerCohorts(db, orgId, range());
      const csv = toCsv(cohortColumns, cohorts.flatMap((c) => c.periods.map((p) => [
        c.cohortMonth, currency, c.customers, money(c.firstOrderRevenueMinor, currency),
        money(c.totalRevenueMinor, currency), money(c.ltvMinor, currency), p.monthOffset,
        p.activeCustomers, p.orders, money(p.revenueMinor, currency), p.retentionBps,
      ])));
      return { filename: "customer-cohorts.csv", csv };
    }
    case "tax-liability": {
      const { rows } = await taxLiability(db, orgId, range());
      const csv = toCsv(liabilityColumns, rows.map((r) => [
        r.countryCode, r.provinceCode, r.taxProvider, r.currency, r.taxesIncluded, r.orderCount,
        money(r.grossSalesMinor, r.currency), money(r.taxableSalesMinor, r.currency),
        money(r.unclassifiedSalesMinor, r.currency), r.basisSource,
        money(r.shippingTaxMinor, r.currency),
        money(r.grossTaxMinor, r.currency), money(r.refundedTaxMinor, r.currency),
        money(r.netTaxLiabilityMinor, r.currency), r.effectiveRateBps,
      ]));
      return { filename: "tax-liability.csv", csv };
    }
    case "conversion-funnel": {
      const data = await conversionFunnel(db, orgId, range());
      const csv = toCsv(funnelColumns, data.rows.map((r) => funnelColumns.map((c) => (r as Record<string, unknown>)[c] ?? "") as (string | number)[]));
      return { filename: "conversion-funnel.csv", csv };
    }
    case "profit-by-product": {
      const data = await profitByProduct(db, orgId, range());
      const cur = data.currency;
      const csv = toCsv(
        ["product_title", "currency", "units_sold", "net_sales", "cost_recorded", "cogs", "gross_profit", "gross_margin_bps"],
        data.rows.map((r) => [
          r.product_title, cur, r.units_sold, money(r.net_sales, cur), r.cost_recorded, money(r.cogs, cur), money(r.gross_profit, cur), r.gross_margin_bps ?? "",
        ]),
      );
      return { filename: "profit-by-product.csv", csv };
    }
    case "inventory-sell-through": {
      const data = await inventorySellThrough(db, orgId, range());
      const csv = toCsv(
        sellThroughColumns,
        data.rows.map((r) => [
          r.product_title, r.variant_title, r.sku ?? "", r.starting_inventory, r.units_sold, r.ending_inventory,
          r.sell_through_bps ?? "", r.avg_daily_units, r.days_of_inventory_remaining ?? "",
        ]),
      );
      return { filename: "inventory-sell-through.csv", csv };
    }
    case "sessions": {
      const data = await sessionsOverTime(db, orgId, range());
      const csv = toCsv(
        ["date", "sessions"],
        data.rows.map((r) => [r.date, r.sessions]),
      );
      return { filename: "sessions.csv", csv };
    }
    case "inventory":
    case "inventory-value": {
      const loc = query("locationId");
      const data = await inventoryOnHand(db, orgId, { locationId: loc ? uuid(loc, "locationId") : undefined });
      const cur = data.currency;
      const csv = toCsv(
        ["product_title", "variant_title", "sku", "location", "currency", "price", "on_hand", "committed", "reserved", "available", "incoming", "inventory_value"],
        data.rows.map((r) => [
          r.product_title, r.variant_title, r.sku ?? "", r.location, cur,
          money(r.price, cur), r.on_hand, r.committed, r.reserved, r.available, r.incoming, money(r.inventory_value, cur),
        ]),
      );
      return { filename: "inventory-value.csv", csv };
    }
    case "low-stock": {
      const data = await lowStock(db, orgId);
      const csv = toCsv(
        ["product_title", "variant_title", "sku", "location", "available", "threshold", "incoming"],
        data.rows.map((r) => [r.product_title, r.variant_title, r.sku ?? "", r.location, r.available, r.threshold, r.incoming]),
      );
      return { filename: "low-stock.csv", csv };
    }
    default:
      throw new WriteError(404, `Unknown report "${slug}"`);
  }
}

export { ordersOverTime, salesOverTime };
