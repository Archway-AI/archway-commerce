import { randomUUIDv7 } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { eq } from "drizzle-orm";
import type { Hono } from "hono";
import { requireVersion } from "../admin/catalog.ts";
import { UserError, WriteError, object, readers } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import { registeredProvider } from "../checkout/block-provider.ts";
import { blockIconUrls, parseCheckoutBlocks, type CheckoutBlock } from "../checkout/blocks.ts";
import type { Write } from "../content/executors.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { checkoutBlocks, outbox, shops } from "../db/schema.ts";
import type { Executors } from "../governance/run.ts";
import { hostAllowed, urlPolicyFor } from "../notifications/urls.ts";
import type { ShopUrls } from "./checkout-theme.ts";

export async function readCheckoutBlocks(db: Queryable, orgId: string) {
  const [row] = await db.select({ blocks: checkoutBlocks.blocks, version: checkoutBlocks.version })
    .from(checkoutBlocks).where(eq(checkoutBlocks.orgId, orgId));
  return checkoutBlocksOf(row);
}

/** The shop's blocks from its cm__checkout_blocks row (undefined or null: it has none), as readCheckoutBlocks answers them. */
export function checkoutBlocksOf(row: { blocks: unknown; version: number } | null | undefined): { blocks: CheckoutBlock[]; version: number } {
  const version = row?.version ?? 0;
  try {
    return { blocks: parseCheckoutBlocks(row?.blocks ?? []), version };
  } catch {
    // A retired block format must not prevent payment or hide an order. Writes still validate strictly.
    return { blocks: [], version };
  }
}

async function input(db: Queryable, orgId: string, body: Record<string, unknown>, urls?: ShopUrls) {
  const parsed = readers.fields(body, { expectedVersion: readers.int32, blocks: parseCheckoutBlocks });
  for (const block of parsed.blocks) {
    if ("source" in block && block.enabled && !await registeredProvider(db, orgId, block)) {
      throw new UserError(400, "Choose an installed app with order read access and its registered HTTPS origin", { field: "blocks" });
    }
  }
  const icons = blockIconUrls(parsed.blocks);
  if (icons.length) {
    const policy = await urlPolicyFor(db, orgId, urls);
    if (icons.some((url) => !hostAllowed(url, policy))) {
      throw new UserError(400, "Block links and icons must be on a storefront, verified domain or media host of the shop", { field: "blocks" });
    }
  }
  return parsed;
}

export async function saveCheckoutBlocks(tx: Tx, orgId: string, blocks: CheckoutBlock[], expectedVersion?: number) {
  const [shop] = await tx.select({ orgId: shops.orgId }).from(shops).where(eq(shops.orgId, orgId)).for("no key update");
  if (!shop) throw new WriteError(404, "Shop not found");
  const current = await readCheckoutBlocks(tx, orgId);
  if (expectedVersion !== undefined) requireVersion(expectedVersion, current.version);
  if (isDeepStrictEqual(blocks, current.blocks)) return { ...current, unchanged: true };
  const version = current.version + 1;
  await tx.insert(checkoutBlocks).values({ orgId, blocks, version })
    .onConflictDoUpdate({ target: checkoutBlocks.orgId, set: { blocks, version, updatedAt: new Date() } });
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "shop/update", payload: { changed: ["checkoutBlocks"], version } });
  return { blocks, version, unchanged: false };
}

export const checkoutBlockExecutors = (write: Write, urls?: ShopUrls): Executors => ({
  "cm.checkout.blocks_set": write(200, async (tx, orgId, params) => {
    const { blocks, expectedVersion } = await input(tx, orgId, object(params.body, "body"), urls);
    return saveCheckoutBlocks(tx, orgId, blocks, expectedVersion);
  }),
});

export function registerCheckoutBlockRoutes(app: Hono, kit: AdminKit, urls?: ShopUrls) {
  const { db, org, read, write } = kit;
  app.get(`${org}/checkout-blocks`, read(readCheckoutBlocks));
  app.put(`${org}/checkout-blocks`, write("cm.checkout.blocks_set", async (orgId, body) => {
    await input(db, orgId, body, urls);
    return { body };
  }));
}
