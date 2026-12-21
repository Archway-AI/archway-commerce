// Importer routes under /admin/v1/orgs/:orgId. Writes are governed actions (src/governance/actions.ts); reads are what the importer needs to
// decide create, update or unchanged. Inputs follow Shopify's Admin input types (see input.ts); a refusal is
// `{error, userErrors: [{field, message, code}]}`, the body Shopify's mutations answer with, plus the plain `error` the other admin routes give.
import type { Hono } from "hono";
import { desc, eq } from "drizzle-orm";
import type { AdminKit } from "../admin/kit.ts";
import { importRuns } from "../db/schema.ts";
import { requirePersonalDataCredential } from "../governance/actor-pii.ts";
import { credentialOf } from "../governance/auth.ts";
import { customerInput, mediaInput, orderImportInput, runInput } from "./input.ts";
import { registerImportJobRoutes } from "./jobs.ts";
import type { ImportDeps } from "./jobs.ts";
import { registerImportedRecordRoutes } from "./records.ts";
import { readOrderBySource } from "./writes.ts";

export function registerImportRoutes(app: Hono, kit: AdminKit, deps: ImportDeps): void {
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
  app.put(`${org}/products/:productId/media`, write("cm.product_media.set", async (_o, body, c) => { mediaInput(body); return { id: id(c, "productId"), body }; }));

  app.post(`${org}/imports`, write("cm.import.record_run", async (_o, body) => { runInput(body); return { body }; }));
  app.get(`${org}/imports`, read(async (_db, orgId) => ({
    runs: (await db.select().from(importRuns).where(eq(importRuns.orgId, orgId)).orderBy(desc(importRuns.createdAt)).limit(50)).map((r) => ({ id: r.id, source: r.source, format: r.format, by: r.by, counts: r.counts, createdAt: r.createdAt.toISOString() })),
  })));
  registerImportJobRoutes(app, kit, deps);
  registerImportedRecordRoutes(app, kit);
}
