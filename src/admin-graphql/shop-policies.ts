import { and, asc, eq } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { POLICY_TYPES, policyInput } from "../content/blog.ts";
import { storefrontOrigin } from "../content/common.ts";
import { shopPolicies } from "../db/schema.ts";
import { gid, iso } from "../format.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { contentTranslations } from "./translations.ts";
import { parseTypedGid } from "./gids.ts";
import { mapWriteError, runGoverned } from "./mutations.ts";

type PolicyType = keyof typeof POLICY_TYPES;
type Row = typeof shopPolicies.$inferSelect;
const types = new Map(Object.entries(POLICY_TYPES).map(([name, policy]) => [policy.kind, name]));

function policyNode(ctx: AdminGraphqlCtx, row: Row, translated = contentTranslations(ctx)) {
  const id = gid("ShopPolicy", row.legacyId);
  return {
    __typename: "ShopPolicy", id, body: row.bodyHtml, title: row.title, type: types.get(row.kind),
    createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt), translations: translated(id),
    url: () => new URL("/policies/" + row.handle, storefrontOrigin(ctx.orgId)).href,
  };
}

export async function policiesForShop(ctx: AdminGraphqlCtx) {
  const rows = await ctx.db.select().from(shopPolicies).where(eq(shopPolicies.orgId, ctx.orgId)).orderBy(asc(shopPolicies.legacyId));
  const translated = contentTranslations(ctx);
  return rows.map((row) => policyNode(ctx, row, translated));
}

export async function resolveShopPolicyNode(ctx: AdminGraphqlCtx, rawId: string) {
  const ref = parseTypedGid(rawId, "ShopPolicy");
  if (ref?.kind !== "legacy") return null;
  const [row] = await ctx.db.select().from(shopPolicies).where(and(eq(shopPolicies.orgId, ctx.orgId), eq(shopPolicies.legacyId, ref.legacyId)));
  return row ? policyNode(ctx, row) : null;
}

const codes = new Set(["PENDING_APPROVAL", "GOVERNANCE_DENIED", "TOO_BIG"]);

export const shopPolicyMutationResolvers = {
  async shopPolicyUpdate(_: unknown, args: { shopPolicy: { type: PolicyType; body: string } }, ctx: AdminGraphqlCtx) {
    const field = ["shopPolicy", "body"];
    const body = args.shopPolicy;
    const failure = (errors: { code?: string; message: string }[]) => ({
      shopPolicy: null, userErrors: errors.map((error) => ({ field, message: error.message, code: error.code && codes.has(error.code) ? error.code : null })),
    });
    try {
      policyInput(body);
      const ran = await runGoverned(ctx, "cm.policy.set", { body }, { field, allowedCodes: codes });
      if (!ran.ok) return failure(ran.userErrors);
      const [row] = await ctx.db.select().from(shopPolicies).where(and(
        eq(shopPolicies.orgId, ctx.orgId), eq(shopPolicies.kind, POLICY_TYPES[body.type].kind),
      ));
      return { shopPolicy: row ? policyNode(ctx, row) : null, userErrors: [] };
    } catch (error) {
      if (error instanceof WriteError && /at most .* bytes/.test(error.message)) return failure([{ code: "TOO_BIG", message: error.message }]);
      const errors = mapWriteError(error, field, codes);
      if (!errors) throw error;
      return failure(errors);
    }
  },
};
