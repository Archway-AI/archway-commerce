// POST /products/:id/duplicate (cm.product.duplicate), registered from routes.ts.
import type { Hono } from "hono";
import { object } from "./input.ts";
import type { AdminKit } from "./kit.ts";
import type { Write } from "../content/executors.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { duplicateInput, duplicateProduct } from "./duplicate.ts";

export function registerDuplicateRoutes(app: Hono, kit: AdminKit): void {
  const { org, write, id } = kit;
  app.post(`${org}/products/:productId/duplicate`, write("cm.product.duplicate", async (_o, body, c) => {
    duplicateInput(body);
    return { id: id(c, "productId"), body };
  }));
}

export function duplicateExecutors(write: Write): Executors {
  return {
    "cm.product.duplicate": write(201, (tx, org, p) => duplicateProduct(tx, org, p.id as string, duplicateInput(object((p as Params).body ?? {}, "body")))),
  };
}
