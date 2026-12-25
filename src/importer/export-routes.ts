import type { Hono } from "hono";
import { uuid, WriteError } from "../admin/input.ts";
import { respondError } from "../http/errors.ts";
import { customerFilters, discountFilters, giftCardFilters, inventoryFilters, productFilters } from "../admin/list-filters.ts";
import type { Query } from "../admin/list-filters.ts";
import { REDIRECT_HEADERS } from "../content/redirect-csv.ts";
import { listRedirectPage } from "../content/redirects.ts";
import type { Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { credentialOf } from "../governance/auth.ts";
import { mayReadPersonalData } from "../governance/pii.ts";
import { orderListFilters } from "../orders/queries.ts";
import type { CsvRow } from "./csv.ts";
import { csvLine } from "./csv.ts";
import { ORDER_HEADERS, orderRows } from "./export-orders.ts";
import { CUSTOMER_HEADERS, DISCOUNT_HEADERS, GIFTCARD_HEADERS, INVENTORY_HEADERS, customerRows, discountRows, giftCardRows, inventoryRows } from "./export-rows.ts";
import { productCsv } from "./read.ts";

type Csv = { headers: CsvRow; rows: AsyncGenerator<CsvRow> };

async function redirectCsv(db: Db, orgId: string, q: Query): Promise<Csv> {
  const filters = { limit: "250", q: q("q"), createdFrom: q("createdFrom"), createdTo: q("createdTo") };
  const first = await listRedirectPage(db, orgId, filters);
  async function* rows() {
    let page = first;
    for (;;) {
      for (const { path, target } of page.redirects) yield [path, target];
      if (!page.nextCursor) return;
      page = await listRedirectPage(db, orgId, { ...filters, after: page.nextCursor });
    }
  }
  return { headers: REDIRECT_HEADERS, rows: rows() };
}

const exportsByResource: Record<string, (db: Db, orgId: string, q: Query) => Csv | Promise<Csv>> = {
  redirects: redirectCsv,
  products: (db, orgId, q) => productCsv(db, orgId, productFilters(q)),
  customers: (db, orgId, q) => ({ headers: CUSTOMER_HEADERS, rows: customerRows(db, orgId, customerFilters(q, true)) }),
  orders: (db, orgId, q) => ({ headers: ORDER_HEADERS, rows: orderRows(db, orgId, orderListFilters(q, true)) }),
  discounts: (db, orgId, q) => ({ headers: DISCOUNT_HEADERS, rows: discountRows(db, orgId, discountFilters(q)) }),
  "gift-cards": (db, orgId, q) => ({ headers: GIFTCARD_HEADERS, rows: giftCardRows(db, orgId, giftCardFilters(q)) }),
  inventory: (db, orgId, q) => ({ headers: INVENTORY_HEADERS, rows: inventoryRows(db, orgId, inventoryFilters(q)) }),
};

// Every private export is refused to a reader without the customer_pii scope above, so the orders filters may search personal data.
const privateExports = new Set(["customers", "gift-cards", "orders"]);

// The body is pulled and cancelled after the route handler has returned, outside the request's scope. Under forced tenant row-level security a
// statement with no org bound sees no rows, so each pull and the cancel bind the org again.
function csvStream(orgId: string, csv: Csv) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(encoder.encode(csvLine(csv.headers))); },
    pull: (controller) => withOrg(orgId, async () => {
      const next = await csv.rows.next();
      if (next.done) controller.close();
      else controller.enqueue(encoder.encode(csvLine(next.value)));
    }),
    cancel: () => withOrg(orgId, async () => { await csv.rows.return(undefined); }),
  });
}

export function registerCsvExports(app: Hono, db: Db): void {
  for (const [resource, build] of Object.entries(exportsByResource)) {
    app.get(`/admin/v1/orgs/:orgId/${resource}/export.csv`, async (c) => {
      if (privateExports.has(resource) && !mayReadPersonalData(credentialOf(c))) {
        return respondError(c, new WriteError(403, "customer personal data needs the customer_pii scope on this key"))!;
      }
      try {
        const orgId = uuid(c.req.param("orgId"), "orgId");
        const csv = await withOrg(orgId, () => build(db, orgId, (key) => c.req.query(key)));
        return new Response(csvStream(orgId, csv), { headers: {
          "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${resource}.csv"`, "cache-control": "private, no-store",
        } });
      } catch (error) {
        const refused = respondError(c, error);
        if (refused) return refused;
        throw error;
      }
    });
  }
}
