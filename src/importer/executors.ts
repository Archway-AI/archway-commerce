// What each importer action does when governance lets it run (same shape as src/content/executors.ts: one transaction, parameters validated
// again with the parsers the planners in routes.ts used).
import { object } from "../admin/input.ts";
import { requirePersonalData } from "../governance/actor-pii.ts";
import type { Params } from "../governance/port.ts";
import type { Executor, Executors } from "../governance/run.ts";
import type { Write } from "../content/executors.ts";
import { customerInput, mediaInput, orderImportInput, runInput } from "./input.ts";
import { queueImportJob } from "./jobs.ts";
import { importedRecordExecutors } from "./records.ts";
import { createCustomer, importOrder, recordRun, setProductMedia, updateCustomer } from "./writes.ts";

const body = (p: Params) => object(p.body ?? {}, "body");
const text = (p: Params, name: string) => p[name] as string;

export function importerExecutors(write: Write): Executors {
  const order = write(201, async (tx, org, p, _request, requester) => {
    const input = orderImportInput(body(p));
    if (input.email) await requirePersonalData(tx, requester);
    return importOrder(tx, org, input);
  });
  return {
    ...importedRecordExecutors(write),
    // The same right the routes ask for, checked again for the requester when the request runs (actor-pii.ts).
    "cm.customer.create": write(201, async (tx, org, p, _request, requester) => { await requirePersonalData(tx, requester); return createCustomer(tx, org, customerInput(body(p))); }),
    "cm.customer.update": write(200, async (tx, org, p, _request, requester) => {
      const patch = customerInput(body(p), { allow: ["expectedVersion"] });
      if (patch.email !== undefined) await requirePersonalData(tx, requester);
      return updateCustomer(tx, org, text(p, "id"), p.expectedVersion as number, patch);
    }),
    // 201 when the order was made, 200 when this Shopify order was already in.
    "cm.order.import": (async (ctx, p) => {
      const result = await order(ctx, p);
      return { ...result, status: (result.body as { created: boolean }).created ? 201 : 200 };
    }) satisfies Executor,
    "cm.product_media.set": write(200, (tx, org, p) => setProductMedia(tx, org, text(p, "id"), mediaInput(body(p)))),
    "cm.import.record_run": write(201, (tx, org, p) => recordRun(tx, org, runInput(body(p)))),
    "cm.import.start": write(201, (tx, org, p, requestId) => queueImportJob(tx, org, body(p), requestId)),
  };
}
