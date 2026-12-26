import { isEnumType, type GraphQLResolveInfo } from "graphql";
import { userError } from "../admin/input.ts";
import { optionEditSnapshot, type OptionOperation } from "../admin/option-edits.ts";
import { shownBody } from "../governance/run.ts";
import { catalogSnapshot } from "./catalog-lifecycle.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { mapWriteError, runGoverned, type GenericUserError } from "./mutations.ts";
import { findProductByGid, productNode } from "./queries.ts";

const action = "cm.product_options.edit";

function edit(operation: OptionOperation) {
  return async (_: unknown, args: { productId: string } & Record<string, unknown>, ctx: AdminGraphqlCtx, info: GraphQLResolveInfo) => {
    const field = [operation === "update" ? "option" : "options"];
    // The four nullable error enums share some, but not all, validation codes.
    const codes = info.schema.getType(info.fieldName[0].toUpperCase() + info.fieldName.slice(1) + "UserErrorCode");
    const failure = (errors: GenericUserError[]) => ({
      userErrors: errors.map(e => ({ ...e, code: isEnumType(codes) && codes.getValue(e.code) ? e.code : null })),
    });
    const { productId, ...changes } = args;
    const body = { operation, ...changes };
    try {
      const params = await catalogSnapshot(ctx, action, { productId, body }, async () => {
        const product = await findProductByGid(ctx, productId);
        if (!product) throw userError(404, ["productId"], "Product not found.", "PRODUCT_DOES_NOT_EXIST");
        const snapshot = await optionEditSnapshot(ctx.db, ctx.orgId, product.id, body);
        return { productId: product.id, expectedVersion: product.version, snapshot, body };
      });
      const ran = await runGoverned(ctx, action, params, { field });
      if (!ran.ok) return failure(ran.userErrors);
      ctx.memo.clear();
      const current = await findProductByGid(ctx, productId);
      const { deletedOptionsIds } = shownBody(ran.result) as { deletedOptionsIds: string[] };
      return { product: current ? productNode(ctx, current) : null, deletedOptionsIds, userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, field);
      if (!errors) throw error;
      return failure(errors);
    }
  };
}

export const optionMutationResolvers = {
  productOptionsCreate: edit("create"),
  productOptionUpdate: edit("update"),
  productOptionsReorder: edit("reorder"),
  productOptionsDelete: edit("delete"),
};
