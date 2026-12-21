// Durable Console store bindings (db/0849): which shop a Console (organization, store) pair signs in to through
// /admin/v1/session/console-exchange. Only the platform credential binds, unbinds and reads them. A pair, once bound, names its shop for good: it
// can be unbound (revoked) and bound again to the same shop, never moved to another, so no shop can take over a Console store another shop held.
// Unbinding a pair, like disabling the shop (cm.shop.disable), revokes every key the exchange minted for the shop at once.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Context } from "hono";
import { UserError, uuid } from "../admin/input.ts";
import { withTx, type Db, type Queryable, type Tx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { consoleBinding } from "../db/preorg.ts";
import { consoleBindings, outbox, shops } from "../db/schema.ts";
import { revokeConsoleKeys } from "../governance/keys.ts";
import type { ExecCtx, Executors } from "../governance/run.ts";
import { PLATFORM_ORG } from "../shop/platform-org.ts";
import { CONSOLE_ID } from "./console-oidc.ts";

/** Serialises, until the transaction ends, binding, unbinding and the exchange's key minting for one shop. */
export const lockConsoleShop = (tx: Tx, orgId: string) => tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`cm.console.shop:${orgId}`}, 0))`);
/** Serialises, until the transaction ends, binding a Console pair and minting a key through it. Taken before lockConsoleShop by every holder of both. */
export const lockConsolePair = (tx: Tx, consoleOrgId: string, consoleStoreId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`cm.console.pair:${JSON.stringify([consoleOrgId, consoleStoreId])}`}, 0))`);

/**
 * Whether the shop has any Console binding row, active or revoked. Such a shop's Console access is the database's alone: the static configuration
 * (ARCHWAY_CONSOLE_OIDC_STORE_BINDINGS_JSON) no longer signs in to it, so unbinding ends every Console sign-in to it, through any pair.
 */
export async function hasConsoleBindings(db: Queryable, orgId: string): Promise<boolean> {
  return (await withOrg(orgId, () => db.select({ orgId: consoleBindings.orgId }).from(consoleBindings).where(eq(consoleBindings.orgId, orgId)).limit(1))).length > 0;
}

/** The Console pair of a bind request. */
export function consolePair(body: Record<string, unknown>): { consoleOrgId: string; consoleStoreId: string } {
  const { consoleOrgId, consoleStoreId } = body;
  if (typeof consoleOrgId !== "string" || !CONSOLE_ID.test(consoleOrgId)) throw new UserError(400, "Expected a Console organization id", { field: "consoleOrgId" });
  if (typeof consoleStoreId !== "string" || !CONSOLE_ID.test(consoleStoreId)) throw new UserError(400, "Expected a Console store id", { field: "consoleStoreId" });
  return { consoleOrgId, consoleStoreId };
}

function requirePlatform(ctx: ExecCtx) {
  if (ctx.orgId !== PLATFORM_ORG || ctx.requester.id !== "platform-admin") throw new UserError(403, "Platform credential required");
}

const queue = (tx: Tx, orgId: string, topic: string, payload: unknown) => tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic, payload });
const activeOf = (orgId: string) => and(eq(consoleBindings.orgId, orgId), isNull(consoleBindings.revokedAt));

export const consoleBindingExecutors: Executors = {
  "cm.shop.console_bind": async (ctx, p) => {
    requirePlatform(ctx);
    const target = uuid(p.orgId, "orgId");
    const pair = consolePair(p);
    return withTx(ctx.db, async tx => {
      // Pair first, then shop: binding and the exchange's mint take both in this order (unbind takes the shop lock only).
      await lockConsolePair(tx, pair.consoleOrgId, pair.consoleStoreId);
      await lockConsoleShop(tx, target);
      const [shop] = await tx.select({ orgId: shops.orgId }).from(shops).where(and(eq(shops.orgId, target), isNull(shops.disabledAt))).for("share");
      if (!shop) throw new UserError(404, "Active shop not found");
      // Another shop's row is hidden from this transaction under row-level security: the lookup function sees every row.
      const owner = await consoleBinding(tx, pair.consoleOrgId, pair.consoleStoreId);
      if (owner && owner.orgId !== target) throw new UserError(409, "Console store is bound to a different shop", { field: "consoleStoreId", code: "TAKEN" });
      const [current] = await tx.select({ consoleOrgId: consoleBindings.consoleOrgId, consoleStoreId: consoleBindings.consoleStoreId })
        .from(consoleBindings).where(activeOf(target));
      const body = { orgId: target, ...pair };
      if (current) {
        if (current.consoleOrgId === pair.consoleOrgId && current.consoleStoreId === pair.consoleStoreId) return { status: 200, body: { ...body, changed: false } };
        throw new UserError(409, "Shop is bound to a different Console store. Unbind it first", { field: "consoleStoreId", code: "CONFLICT" });
      }
      if (owner) {
        await tx.update(consoleBindings).set({ revokedAt: null, updatedAt: sql`clock_timestamp()` }).where(and(
          eq(consoleBindings.consoleOrgId, pair.consoleOrgId), eq(consoleBindings.consoleStoreId, pair.consoleStoreId), eq(consoleBindings.orgId, target)));
      } else {
        await tx.insert(consoleBindings).values({ orgId: target, ...pair });
      }
      await queue(tx, target, "shop/console_bind", body);
      return { status: 200, body: { ...body, changed: true } };
    }, { orgId: target });
  },
  "cm.shop.console_unbind": async (ctx, p) => {
    requirePlatform(ctx);
    const target = uuid(p.orgId, "orgId");
    return withTx(ctx.db, async tx => {
      await lockConsoleShop(tx, target);
      if (!(await tx.select({ orgId: shops.orgId }).from(shops).where(eq(shops.orgId, target))).length) throw new UserError(404, "Shop not found");
      const now = new Date();
      const [revoked] = await tx.update(consoleBindings).set({ revokedAt: now, updatedAt: now }).where(activeOf(target))
        .returning({ consoleOrgId: consoleBindings.consoleOrgId, consoleStoreId: consoleBindings.consoleStoreId });
      // Every session the exchange opened for this shop ends now, whichever binding (or the static configuration) it came through.
      const revokedKeys = await revokeConsoleKeys(tx, target, now);
      if (revoked) await queue(tx, target, "shop/console_unbind", { orgId: target, ...revoked, revokedKeys });
      return { status: 200, body: { orgId: target, unbound: !!revoked, revokedKeys } };
    }, { orgId: target });
  },
};

/** GET /admin/v1/platform/shops/:orgId/console-binding: the shop's active binding, or null. */
export const consoleBindingRead = (db: Db) => async (c: Context) => {
  const orgId = uuid(c.req.param("orgId"), "orgId");
  const [shop] = await db.select({ orgId: shops.orgId }).from(shops).where(eq(shops.orgId, orgId));
  if (!shop) return c.json({ error: "Shop not found" }, 404);
  const [binding] = await withOrg(orgId, () => db.select({
    consoleOrgId: consoleBindings.consoleOrgId, consoleStoreId: consoleBindings.consoleStoreId, createdAt: consoleBindings.createdAt, updatedAt: consoleBindings.updatedAt,
  }).from(consoleBindings).where(activeOf(orgId)));
  return c.json({ orgId, binding: binding ?? null });
};
