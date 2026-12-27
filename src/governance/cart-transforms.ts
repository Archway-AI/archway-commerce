import { expectedVersion, object, UserError, uuid } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import type { Queryable } from "../db/client.ts";
import { createCartTransform, deleteCartTransform, type TransformOwner } from "../functions/cart-transforms.ts";
import { checkFunctionReferences, functionMetafieldInputs } from "./function-metafields.ts";
import type { Actor } from "./port.ts";
import type { Executors } from "./run.ts";

// Parse both the API input and the governed snapshot. Only the executor assigns metafield IDs.
export async function transformOptions(db: Queryable, orgId: string, owner: TransformOwner, input: Record<string, unknown>) {
  const functionHandle = input.functionHandle;
  if (typeof functionHandle !== "string" || !functionHandle.trim()) {
    throw new UserError(400, "Supply a function handle.", { field: "functionHandle", code: "MISSING_FUNCTION_IDENTIFIER" });
  }
  if (functionHandle.includes("\0")) throw new UserError(400, "Invalid function handle.", { field: "functionHandle" });
  const blockOnFailure = input.blockOnFailure ?? false;
  if (typeof blockOnFailure !== "boolean") throw new UserError(400, "Expected a boolean.", { field: "blockOnFailure" });
  const metafields = await functionMetafieldInputs(db, orgId, owner, input.metafields ?? []);
  return { functionHandle, blockOnFailure, metafields };
}

function requesterApp(requester: Actor): TransformOwner {
  if (!requester.app) throw new UserError(403, "Only an installed app can manage its cart transform.");
  return requester.app;
}

export function cartTransformExecutors(write: Write): Executors {
  return {
    "cm.cart_transform.create": write(201, async (tx, orgId, params, _requestId, requester) => {
      const owner = requesterApp(requester);
      const body = object(params.body, "body");
      const options = await transformOptions(tx, orgId, owner, body);
      await checkFunctionReferences(tx, orgId, options.metafields);
      return createCartTransform(tx, orgId, owner, {
        ...options,
        functionId: uuid(body.functionId, "functionId"),
        functionVersion: expectedVersion({ expectedVersion: body.functionVersion }, undefined),
      });
    }),
    "cm.cart_transform.delete": write(200, (tx, orgId, params, _requestId, requester) =>
      deleteCartTransform(tx, orgId, requesterApp(requester), uuid(params.id, "id"))),
  };
}
