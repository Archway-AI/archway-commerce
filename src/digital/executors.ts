// What the digital download actions do when governance lets them run: one transaction each (src/governance/executors.ts hands over the write wrapper).
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { assertKnownKeys, object, uuid, WriteError } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import { digitalAssets, orders, variants } from "../db/schema.ts";
import type { Tx } from "../db/client.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { assetView, reissueDigitalGrants, revokeDigitalGrants, safeFilename } from "./store.ts";

const body = (p: Params) => object(p.body ?? {}, "body");

function whole(value: unknown, field: string, min: number, max: number, nullable: boolean): number | null {
  if (value === null || value === undefined) {
    if (nullable) return null;
    throw new WriteError(400, `${field} is required`);
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new WriteError(400, `${field} must be a whole number from ${min} to ${max}`);
  return value;
}

async function lockedOrder(tx: Tx, orgId: string, orderId: string) {
  const [order] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, orderId))).for("update");
  if (!order) throw new WriteError(404, "order not found");
  return order;
}

export function digitalExecutors(write: Write): Executors {
  return {
    "cm.digital_asset.attach": write(201, async (tx, org, p) => {
      const b = body(p);
      assertKnownKeys(b, ["variantId", "filename", "contentType", "byteSize", "storageKey", "sha256", "maxDownloads", "linkTtlDays"]);
      const variantId = uuid(b.variantId, "variantId");
      const storageKey = String(b.storageKey ?? "");
      // The file must be this shop's private object: a request cannot point an asset at another shop's bytes.
      if (!storageKey.toLowerCase().startsWith(`${org.toLowerCase()}/digital/`)) throw new WriteError(400, "storageKey is not this shop's private file");
      const sha256 = String(b.sha256 ?? "");
      if (!/^[0-9a-f]{64}$/.test(sha256)) throw new WriteError(400, "sha256 must be a hex digest");
      const [variant] = await tx.select({ id: variants.id }).from(variants).where(and(eq(variants.orgId, org), eq(variants.id, variantId)));
      if (!variant) throw new WriteError(404, "variant not found");
      const [row] = await tx.insert(digitalAssets).values({
        orgId: org, id: randomUUID(), variantId, filename: safeFilename(String(b.filename ?? "")), contentType: String(b.contentType ?? "application/octet-stream").slice(0, 255),
        byteSize: whole(b.byteSize, "byteSize", 1, Number.MAX_SAFE_INTEGER, false)!, storageKey, sha256,
        maxDownloads: whole(b.maxDownloads, "maxDownloads", 1, 1_000_000, true), linkTtlDays: whole(b.linkTtlDays, "linkTtlDays", 1, 3650, true),
      }).returning();
      return { digitalAsset: assetView(row) };
    }),
    "cm.digital_asset.delete": write(200, async (tx, org, p) => {
      const id = uuid(p.id, "id");
      const variantId = uuid(p.variantId, "variantId");
      const gone = await tx.delete(digitalAssets).where(and(eq(digitalAssets.orgId, org), eq(digitalAssets.id, id), eq(digitalAssets.variantId, variantId))).returning({ id: digitalAssets.id });
      if (!gone.length) throw new WriteError(404, "digital asset not found");
      return { deleted: true, id };
    }),
    "cm.digital_grant.revoke": write(200, async (tx, org, p) => {
      const order = await lockedOrder(tx, org, uuid(p.orderId, "orderId"));
      const revoked = await revokeDigitalGrants(tx, org, order.id, p.grantId === undefined ? undefined : uuid(p.grantId, "grantId"));
      return { revoked };
    }),
    "cm.digital_grant.reissue": write(200, async (tx, org, p) => {
      const order = await lockedOrder(tx, org, uuid(p.orderId, "orderId"));
      const grants = await reissueDigitalGrants(tx, order, p.grantId === undefined ? undefined : uuid(p.grantId, "grantId"));
      if (!grants) throw new WriteError(409, "This order owes no downloads: it is unpaid, held, cancelled or refunded, or the grant is not on it.");
      return { reissued: grants.length };
    }),
  };
}
