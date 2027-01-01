import { userError } from "../admin/input.ts";
import { checkBatchSize, productMediaRows } from "../admin/variant-batches.ts";
import { catalogSnapshot, completedJob, movePosition, type MoveInput } from "./catalog-lifecycle.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { mapWriteError, runGoverned } from "./mutations.ts";
import { findProductByGid } from "./queries.ts";
import { mediaByGid } from "./variant-operations.ts";

const codes = new Set(["INVALID", "PRODUCT_DOES_NOT_EXIST", "MEDIA_DOES_NOT_EXIST_ON_PRODUCT", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);

export const productMediaMutationResolvers = {
  async productReorderMedia(_parent: unknown, args: { id: string; moves: MoveInput[] }, ctx: AdminGraphqlCtx) {
    const action = "cm.product_media.reorder";
    const field = ["moves"];
    try {
      const params = await catalogSnapshot(ctx, action, args, async () => {
        checkBatchSize(args.moves.length, "moves");
        const product = await findProductByGid(ctx, args.id);
        if (!product) throw userError(404, ["id"], "Product not found.", "PRODUCT_DOES_NOT_EXIST");
        const items = await productMediaRows(ctx.db, ctx.orgId, product.id);
        const moves = args.moves.map((move, i) => {
          const item = mediaByGid(items, move.id);
          if (!item) throw userError(400, ["moves", i, "id"], "Media not found on this product.", "MEDIA_DOES_NOT_EXIST_ON_PRODUCT");
          return { id: item.id, newPosition: movePosition(move.newPosition, i) };
        });
        const media = items.map(({ id, kind }) => ({ id, kind }));
        return { id: product.id, expectedVersion: product.version, media, body: { moves } };
      });
      const ran = await runGoverned(ctx, action, params, { field, allowedCodes: codes });
      if (!ran.ok) return { job: null, mediaUserErrors: ran.userErrors, userErrors: ran.userErrors };
      ctx.memo.clear();
      return { job: completedJob(ran.request.id), mediaUserErrors: [], userErrors: [] };
    } catch (error) {
      const mediaUserErrors = mapWriteError(error, field, codes);
      if (!mediaUserErrors) throw error;
      return { job: null, mediaUserErrors, userErrors: mediaUserErrors };
    }
  },
};
