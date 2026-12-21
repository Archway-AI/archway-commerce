// Declarative report catalog and RFC 4180 CSV export built directly over the single reports query layer.
import { WriteError, uuid } from "../admin/input.ts";
import type { Db } from "../db/client.ts";
import { fractionDigits } from "../format.ts";
import { toCsv } from "../importer/csv.ts";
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

export const REPORT_CATALOG: readonly ReportDefinition[] = [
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
export function formatMinorDecimal(minor: number | null | undefined, currency: string | null): string {
  if (minor === null || minor === undefined) return "";
  const d = fractionDigits(currency ?? "USD");
  const neg = minor < 0;
  const abs = Math.abs(Math.trunc(minor)).toString().padStart(d + 1, "0");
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
  const money = (v: number | null | undefined, cur: string | null) => formatMinorDecimal(v, cur);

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
