// The collection edit page's routes: the read, the manual reorder (cm.collection.reorder_products) and the product search for the membership picker.
import type { Hono } from "hono";
import { object } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { collectionDuplicateInput, duplicateCollection } from "./collection-duplicate.ts";
import { readCollection } from "./collection-read.ts";
import { reorderInput, reorderProducts } from "./collection-reorder.ts";
import { searchProducts } from "./product-search.ts";

export function registerCollectionAdminRoutes(app: Hono, kit: AdminKit): void {
  const { org, read, write, id, version } = kit;
  app.get(`${org}/collections/:collectionId`, read((db, orgId, c) => readCollection(db, orgId, id(c, "collectionId"))));
  app.post(`${org}/collections/:collectionId/reorder`, write("cm.collection.reorder_products", async (_o, body, c) => {
    reorderInput(body);
    return { id: id(c, "collectionId"), expectedVersion: version(c, body), body };
  }));
  app.get(`${org}/catalog/product-search`, read((db, orgId, c) => searchProducts(db, orgId, c.req.query())));
}

export function collectionAdminExecutors(write: Write): Executors {
  const body = (p: Params) => object(p.body ?? {}, "body");
  return {
    "cm.collection.duplicate": write(201, (tx, org, p) => duplicateCollection(tx, org, p.id as string, p.expectedVersion as number, collectionDuplicateInput(body(p)))),
    "cm.collection.reorder_products": write(200, (tx, org, p) => reorderProducts(tx, org, p.id as string, p.expectedVersion as number, reorderInput(body(p)))),
  };
}
