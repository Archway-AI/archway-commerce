// Admin routes for bundles, under /admin/v1/orgs/:orgId. Each write is one governed action (cm.bundle.*). 4xx bodies carry Shopify's `userErrors`.
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { listBundles, readBundle } from "./bundles.ts";
import { bundleCreateInput, bundleUpdateInput } from "./input.ts";

export function registerBundleRoutes(app: Hono, kit: AdminKit): void {
  const { org, write, read, id, version } = kit;
  app.get(`${org}/bundles`, read(async (db, orgId) => listBundles(db, orgId)));
  app.get(`${org}/bundles/:productId`, read(async (db, orgId, c) => readBundle(db, orgId, id(c, "productId"))));
  // productBundleCreate
  app.post(`${org}/bundles`, write("cm.bundle.create", async (_o, body) => { bundleCreateInput(body); return { body }; }));
  // productBundleUpdate
  app.patch(`${org}/bundles/:productId`, write("cm.bundle.update", async (_o, body, c) => {
    bundleUpdateInput(body);
    return { id: id(c, "productId"), expectedVersion: version(c, body), body };
  }));
  app.delete(`${org}/bundles/:productId`, write("cm.bundle.delete", async (_o, body, c) => ({ id: id(c, "productId"), expectedVersion: version(c, body) })));
}
