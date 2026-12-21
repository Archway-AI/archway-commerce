// Small things the content modules share.
import { randomUUIDv7 } from "node:crypto";
import type { Tx } from "../db/client.ts";
import { outbox } from "../db/schema.ts";
import { DEV_STOREFRONT_ORIGIN, isLocalDeployment } from "../ops/deployment.ts";
import { shopSettings } from "../shop/settings.ts";

/**
 * The storefront's public origin, for the absolute URLs the Storefront API, the menus and the sitemaps return. It is the shop's setting
 * (STOREFRONT_ORIGIN). Only a developer's machine falls back to localhost; anywhere else a missing setting is an error, never a link to localhost.
 */
export function storefrontOrigin(orgId: string): string {
  return storefrontOriginFrom(shopSettings(orgId).urls.storefrontOrigin);
}

export function storefrontOriginFrom(configured: string | undefined): string {
  const set = configured?.trim();
  if (set) return set;
  if (isLocalDeployment(process.env)) return DEV_STOREFRONT_ORIGIN;
  throw new Error("STOREFRONT_ORIGIN is not set: the storefront's origin is required outside local development");
}

/** Queues one outbox row in the caller's transaction. The delivery job sends the topics in STOREFRONT_TOPICS to the storefront. */
export async function queueContentEvent(tx: Tx, orgId: string, topic: string, payload: Record<string, unknown>) {
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic, payload });
}

/** Shopify resource gids to the numeric legacy id the tables store. */
export const legacyOf = (row: { legacyId: bigint }) => Number(row.legacyId);

export const slugify = (text: string) =>
  text.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "item";
