// Importer routes under /admin/v1/orgs/:orgId. Writes are governed actions (src/governance/actions.ts); reads are what the importer needs to
// decide create, update or unchanged. Inputs follow Shopify's Admin input types (see input.ts); a refusal is
// `{error, userErrors: [{field, message, code}]}`, the body Shopify's mutations answer with, plus the plain `error` the other admin routes give.
import type { Hono } from "hono";
import { desc, eq } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { governedMetafieldParams } from "../content/data.ts";
import { carryMetafieldValue, withMetafieldValueScope } from "../content/order-metafield-values.ts";
import { importRuns } from "../db/schema.ts";
import { requirePersonalDataCredential } from "../governance/actor-pii.ts";
import { credentialOf } from "../governance/auth.ts";
import type { GovRuntime } from "../governance/run.ts";
import { registerCanonicalBulkImportRoute } from "./canonical-bulk-route.ts";
import { customerInput, mediaInput, orderImportInput, runInput } from "./input.ts";
import { registerImportJobRoutes } from "./jobs.ts";
import type { ImportDeps } from "./jobs.ts";
import { registerImportedRecordRoutes } from "./records.ts";
import { readOrderBySource } from "./writes.ts";

export function registerImportRoutes(app: Hono, kit: AdminKit, deps: ImportDeps, rt: GovRuntime): void {
  const { db, org, write, read, id, version } = kit;
  // GET /products?handle= and GET /customers?email= (one record, by the key the importer matches on) are answered by the lists in admin/reads.ts.
  app.get(`${org}/orders-by-source/:sourceId`, read(async (_db, orgId, c) => ({ order: await readOrderBySource(db, orgId, c.req.param("sourceId") ?? "") })));

  // Naming an email is a search of the customer list for a reader without customer_pii (actor-pii.ts), so it needs the scope, and is refused before anything is looked up or held.
  app.post(`${org}/customers`, write("cm.customer.create", async (_o, body, c) => { requirePersonalDataCredential(credentialOf(c)); customerInput(body); return { body }; }));
  app.patch(`${org}/customers/:customerId`, write("cm.customer.update", async (_o, body, c) => {
    if (customerInput(body, { allow: ["expectedVersion"] }).email !== undefined) requirePersonalDataCredential(credentialOf(c));
    return { id: id(c, "customerId"), expectedVersion: version(c, body), body };
  }));
  app.post(`${org}/orders/import`, write("cm.order.import", async (_o, body, c) => {
    if (orderImportInput(body).email) requirePersonalDataCredential(credentialOf(c));
    return { body };
  }));
  // Private ORDER metafield import uses the same value-stubbing transport as Admin GraphQL metafieldsSet so raw values never enter governance history.
  const putOrderMetafields = write("cm.metafield.set", async (orgId, body, c) => {
    requirePersonalDataCredential(credentialOf(c));
    const { body: paramsBody, orderValues } = governedMetafieldParams(orgId, body, { allowOrder: true });
    if (paramsBody.metafields.some((m) => m.ownerType !== "ORDER")) {
      throw new WriteError(400, "Only ORDER metafields may be written through /imports/order-metafields");
    }
    for (const v of orderValues) carryMetafieldValue(orgId, v);
    return { body: paramsBody };
  });
  app.put(`${org}/imports/order-metafields`, (c, next) => withMetafieldValueScope(c.req.param("orgId") ?? "", next), putOrderMetafields);
  app.put(`${org}/products/:productId/media`, write("cm.product_media.set", async (_o, body, c) => { mediaInput(body); return { id: id(c, "productId"), body }; }));

  app.post(`${org}/imports`, write("cm.import.record_run", async (_o, body) => { runInput(body); return { body }; }));
  app.get(`${org}/imports`, read(async (_db, orgId) => ({
    runs: (await db.select().from(importRuns).where(eq(importRuns.orgId, orgId)).orderBy(desc(importRuns.createdAt)).limit(50)).map((r) => ({ id: r.id, source: r.source, format: r.format, by: r.by, counts: r.counts, createdAt: r.createdAt.toISOString() })),
  })));
  registerCanonicalBulkImportRoute(app, kit, rt);
  registerImportJobRoutes(app, kit, deps);
  registerImportedRecordRoutes(app, kit);
}
