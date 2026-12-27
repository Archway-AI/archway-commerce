import { GraphQLError } from "graphql";
import type { ActionName } from "../governance/actions.ts";
import type { Params } from "../governance/port.ts";
import { catalogSnapshot } from "./catalog-lifecycle.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { mapWriteError, runGoverned } from "./mutations.ts";
import { shopifyFunctionFor } from "./shopify-functions.ts";
import { iso } from "../format.ts";
import type { CustomizationRow } from "../functions/customization-store.ts";
import type { ValidationRow } from "../functions/validations.ts";
import { functionFailures, type FunctionReceipt, type RegistrationKind } from "../governance/function-history.ts";
import { functionMetafields } from "./function-metafields.ts";
import { adminGid } from "./gids.ts";

export function registrationOwner(ctx: AdminGraphqlCtx) {
  const app = ctx.credential.app;
  if (!app) throw new GraphQLError("Function registrations require an installed app.", { extensions: { code: "ACCESS_DENIED" } });
  return { appId: app.appId, installationId: app.installationId };
}

// Pin a mutable target once. Retries use its recorded versions even when the registration has since been deleted.
export async function submitRegistration(
  ctx: AdminGraphqlCtx, action: Extract<ActionName, `cm.${"payment_customization" | "delivery_customization" | "validation"}.${string}`>,
  args: Params, field: string[], allowedCodes: ReadonlySet<string>, prepare: (owner: ReturnType<typeof registrationOwner>) => Promise<Params>,
) {
  const owner = registrationOwner(ctx);
  try {
    const params = await catalogSnapshot(ctx, action, { owner, args }, () => prepare(owner));
    return await runGoverned(ctx, action, params, { field, allowedCodes });
  } catch (error) {
    const userErrors = mapWriteError(error, field, allowedCodes);
    if (!userErrors) throw error;
    return { ok: false as const, userErrors };
  }
}

type Registration = CustomizationRow | ValidationRow;
const ownerTypes = {
  PaymentCustomization: "PAYMENT_CUSTOMIZATION",
  DeliveryCustomization: "DELIVERY_CUSTOMIZATION",
  Validation: "VALIDATION",
} as const;

async function errorHistory(ctx: AdminGraphqlCtx, kind: RegistrationKind, row: Registration | FunctionReceipt<Registration>) {
  const first = "firstFailureAt" in row ? row.firstFailureAt
    : (await once(ctx, kind + "-errors", () => functionFailures(ctx.db, kind, row))).get(row.id);
  if (!first) return null;
  // Failures stay in the local run log. No provider shares these errors.
  return { errorsFirstOccurredAt: first, firstOccurredAt: first, hasBeenSharedSinceLastError: false, hasSharedRecentErrors: false };
}

export function registrationFields(ctx: AdminGraphqlCtx, kind: RegistrationKind, row: Registration, owner: () => unknown) {
  return {
    __typename: kind,
    id: adminGid(kind, row.id),
    createdAt: iso(row.createdAt),
    enabled: row.enabled,
    title: row.title,
    shopifyFunction: () => shopifyFunctionFor(ctx, row.functionId),
    errorHistory: () => errorHistory(ctx, kind, row),
    ...functionMetafields(ctx, row, ownerTypes[kind], owner),
  };
}
