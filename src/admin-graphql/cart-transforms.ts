import { GraphQLError } from "graphql";
import { UserError } from "../admin/input.ts";
import { satisfies } from "../apps/scopes.ts";
import { iso } from "../format.ts";
import {
  findCartTransformFunction, getCartTransform, listCartTransforms, type CartTransformRow,
} from "../functions/cart-transforms.ts";
import { transformOptions } from "../governance/cart-transforms.ts";
import { shownBody } from "../governance/run.ts";
import { catalogSnapshot } from "./catalog-lifecycle.ts";
import { functionField, functionMetafields } from "./function-metafields.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { mapWriteError, runGoverned } from "./mutations.ts";
import { paginate, type PageArgs } from "./paging.ts";

const createCodes = new Set([
  "INPUT_INVALID", "FUNCTION_NOT_FOUND", "FUNCTION_ALREADY_REGISTERED", "FUNCTION_DOES_NOT_IMPLEMENT",
  "INVALID_METAFIELDS", "MAXIMUM_CART_TRANSFORMS", "MISSING_FUNCTION_IDENTIFIER", "PENDING_APPROVAL", "GOVERNANCE_DENIED",
]);
const deleteCodes = new Set(["NOT_FOUND", "UNAUTHORIZED_APP_SCOPE", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);

function installation(ctx: AdminGraphqlCtx) {
  const app = ctx.credential.app;
  if (!app) throw new GraphQLError("Cart transforms require an installed app.", { extensions: { code: "ACCESS_DENIED" } });
  return { appId: app.appId, installationId: app.installationId };
}

function transforms(ctx: AdminGraphqlCtx) {
  const owner = installation(ctx);
  return once(ctx, "cart-transforms", () => listCartTransforms(ctx.db, ctx.orgId, owner));
}

function cartTransformNode(ctx: AdminGraphqlCtx, row: CartTransformRow) {
  return {
    __typename: "CartTransform",
    id: adminGid("CartTransform", row.id),
    blockOnFailure: row.blockOnFailure,
    createdAt: iso(row.createdAt),
    functionId: row.functionId,
    ...functionMetafields(ctx, row, "CARTTRANSFORM", (): unknown => cartTransformNode(ctx, row)),
  };
}

export async function transformMetafieldById(ctx: AdminGraphqlCtx, legacyId: bigint) {
  if (!ctx.credential.app || !satisfies(ctx.credential.app.scopes, ["read_cart_transforms"])) return null;
  for (const transform of await transforms(ctx)) {
    const field = transform.metafields.find(value => value.legacyId === String(legacyId));
    if (field) return functionField(transform, "CARTTRANSFORM", field, () => cartTransformNode(ctx, transform));
  }
  return null;
}

export async function resolveCartTransformNode(ctx: AdminGraphqlCtx, rawId: string) {
  const id = parseTypedGid(rawId, "CartTransform");
  if (!ctx.credential.app || id?.kind !== "uuid") return null;
  const row = (await transforms(ctx)).find(item => item.id === id.id);
  return row ? cartTransformNode(ctx, row) : null;
}

export const cartTransformQueryResolvers = {
  async cartTransforms(_: unknown, args: PageArgs, ctx: AdminGraphqlCtx) {
    return paginate("CartTransform", await transforms(ctx), row => row.id, args, row => cartTransformNode(ctx, row));
  },
};

type CreateArgs = {
  functionHandle?: string | null;
  blockOnFailure?: boolean | null;
  metafields?: Record<string, unknown>[] | null;
};

export const cartTransformMutationResolvers = {
  async cartTransformCreate(_: unknown, args: CreateArgs, ctx: AdminGraphqlCtx) {
    const owner = installation(ctx);
    const action = "cm.cart_transform.create";
    const opts = { field: ["functionHandle"], allowedCodes: createCodes, fallbackCode: "INPUT_INVALID" };
    try {
      const params = await catalogSnapshot(ctx, action, { owner, args }, async () => {
        const options = await transformOptions(ctx.db, ctx.orgId, owner, args);
        const fn = await findCartTransformFunction(ctx.db, ctx.orgId, owner, options.functionHandle);
        if (!fn) throw new UserError(404, "Cart transform function not found.", { field: opts.field, code: "FUNCTION_NOT_FOUND" });
        return { body: { ...options, functionId: fn.id, functionVersion: fn.version } };
      });
      const result = await runGoverned(ctx, action, params, opts);
      if (!result.ok) return { cartTransform: null, userErrors: result.userErrors };
      return { cartTransform: cartTransformNode(ctx, shownBody(result.result) as CartTransformRow), userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, opts.field, opts.allowedCodes, opts.fallbackCode);
      if (!userErrors) throw error;
      return { cartTransform: null, userErrors };
    }
  },

  async cartTransformDelete(_: unknown, args: { id: string }, ctx: AdminGraphqlCtx) {
    const owner = installation(ctx);
    const action = "cm.cart_transform.delete";
    const opts = { field: ["id"], allowedCodes: deleteCodes, fallbackCode: "NOT_FOUND" };
    try {
      const params = await catalogSnapshot(ctx, action, { owner, args }, async () => {
        const id = parseTypedGid(args.id, "CartTransform");
        if (id?.kind !== "uuid" || !await getCartTransform(ctx.db, ctx.orgId, owner, id.id)) {
          throw new UserError(404, "Cart transform not found.", { field: opts.field, code: "NOT_FOUND" });
        }
        return { id: id.id };
      });
      const result = await runGoverned(ctx, action, params, opts);
      if (!result.ok) return { deletedId: null, userErrors: result.userErrors };
      const { id } = shownBody(result.result) as { id: string };
      return { deletedId: adminGid("CartTransform", id), userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, opts.field, opts.allowedCodes, opts.fallbackCode);
      if (!userErrors) throw error;
      return { deletedId: null, userErrors };
    }
  },
};
