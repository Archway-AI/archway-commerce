import { GraphQLError } from "graphql";
import { UserError } from "../admin/input.ts";
import { selectedNamespace } from "../apps/metafield-namespace.ts";
import { satisfies } from "../apps/scopes.ts";
import { iso } from "../format.ts";
import {
  findCartTransformFunction, getCartTransform, listCartTransforms, type CartTransformRow, type TransformMetafield,
} from "../functions/cart-transforms.ts";
import { transformAppLegacyId, transformOptions } from "../governance/cart-transforms.ts";
import { shownBody } from "../governance/run.ts";
import { catalogSnapshot } from "./catalog-lifecycle.ts";
import { metafieldNode } from "./catalog-metafield-query.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { mapWriteError, runGoverned } from "./mutations.ts";
import { checkInputSize, paginate, type PageArgs } from "./paging.ts";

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

type MetafieldArgs = PageArgs & { namespace?: string | null; keys?: string[] | null };

function transformField(row: CartTransformRow, value: TransformMetafield) {
  if (!value.legacyId) throw new Error("Cart transform metafield has no legacy ID.");
  return {
    ...metafieldNode({
      ...value, id: value.legacyId, legacyId: BigInt(value.legacyId), ownerType: "CARTTRANSFORM", ownerId: row.id,
      orgId: row.orgId, createdAt: row.createdAt, updatedAt: row.createdAt,
    }),
    transform: row,
  };
}

function cartTransformNode(ctx: AdminGraphqlCtx, row: CartTransformRow) {
  const appId = () => once(ctx, "cart-transform-app-id", () => transformAppLegacyId(ctx.db, ctx.orgId, row));
  return {
    __typename: "CartTransform",
    id: adminGid("CartTransform", row.id),
    blockOnFailure: row.blockOnFailure,
    createdAt: iso(row.createdAt),
    functionId: row.functionId,
    metafield: async ({ namespace, key }: { namespace?: string | null; key: string }) => {
      const resolved = selectedNamespace(namespace, await appId());
      const match = row.metafields.find(field => field.namespace === resolved && field.key === key);
      return match ? transformField(row, match) : null;
    },
    metafields: async (args: MetafieldArgs) => {
      if (args.keys) checkInputSize("keys", args.keys.length);
      const legacyId = args.namespace != null || args.keys?.length ? await appId() : undefined;
      const namespace = selectedNamespace(args.namespace, legacyId);
      const keys = args.keys && new Set(args.keys.map(key => {
        const at = key.indexOf(".");
        if (at < 1) throw new GraphQLError("Metafield keys must be qualified by namespace.", { extensions: { code: "BAD_USER_INPUT" } });
        const requested = selectedNamespace(key.slice(0, at), legacyId);
        return requested ? requested + key.slice(at) : null;
      }));
      const fields = row.metafields.filter(field =>
        (args.namespace == null || namespace === field.namespace) && (!keys || keys.has(field.namespace + "." + field.key)));
      return paginate("Metafield", fields, field => field.legacyId!, args, field => transformField(row, field));
    },
  };
}

// Keep the owner attached to the same snapshot as its fields, including a replay after deletion.
export function transformMetafieldOwner(ctx: AdminGraphqlCtx, parent: unknown) {
  const { transform } = parent as ReturnType<typeof transformField>;
  const app = ctx.credential.app;
  if (!app || !satisfies(app.scopes, ["read_cart_transforms"]) || transform.orgId !== ctx.orgId ||
      transform.installationId !== app.installationId || transform.appId !== app.appId) return null;
  return cartTransformNode(ctx, transform);
}

export async function transformMetafieldById(ctx: AdminGraphqlCtx, legacyId: bigint) {
  if (!ctx.credential.app || !satisfies(ctx.credential.app.scopes, ["read_cart_transforms"])) return null;
  for (const transform of await transforms(ctx)) {
    const field = transform.metafields.find(value => value.legacyId === String(legacyId));
    if (field) return transformField(transform, field);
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
