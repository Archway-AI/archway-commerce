import { randomUUIDv7 } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { userError, WriteError } from "../admin/input.ts";
import { setMetafields } from "../content/data.ts";
import type { Write } from "../content/executors.ts";
import type { Tx } from "../db/client.ts";
import { locations } from "../db/schema.ts";
import type { Executors } from "../governance/run.ts";
import { queueEvent } from "../orders/common.ts";
import { locationMetafields, parseDeactivate, parseLocation } from "./input.ts";
import { activateLocation, deactivateLocation, lockLocation, requireOtherOnlineLocation, setDefaultLocation } from "./manage.ts";

async function saveLocation(tx: Tx, orgId: string, id: string | null, raw: unknown, merchantOnly: boolean) {
  const { metafields, ...fields } = parseLocation(raw, !id);
  let location: typeof locations.$inferSelect;
  if (id) {
    const current = await lockLocation(tx, orgId, id);
    if (fields.fulfillsOnlineOrders === false) await requireOtherOnlineLocation(tx, orgId, current, "fulfillsOnlineOrders");
    [location] = await tx.update(locations).set({ ...fields, address: { ...current.address, ...fields.address } })
      .where(and(eq(locations.orgId, orgId), eq(locations.id, id))).returning();
  } else {
    [location] = await tx.insert(locations).values({ ...fields, orgId, id: randomUUIDv7(), name: fields.name! }).returning();
  }
  if (metafields?.length) {
    try {
      await setMetafields(tx, orgId, locationMetafields(metafields, location.id), merchantOnly);
    } catch (err) {
      if (err instanceof WriteError && !err.userErrors) throw userError(err.status, ["metafields"], err.message, "INVALID");
      throw err;
    }
  }
  await queueEvent(tx, orgId, id ? "locations/update" : "locations/create", location);
  return { location };
}

export function locationExecutors(write: Write): Executors {
  return {
    "cm.location.create": write(201, (tx, orgId, p) => saveLocation(tx, orgId, null, p.body, p.merchantOnly === true)),
    "cm.location.update": write(200, (tx, orgId, p) => saveLocation(tx, orgId, String(p.id), p.body, p.merchantOnly === true)),
    "cm.location.activate": write(200, (tx, orgId, p) => activateLocation(tx, orgId, String(p.id))),
    "cm.location.set_default": write(200, (tx, orgId, p) => setDefaultLocation(tx, orgId, String(p.id))),
    "cm.location.deactivate": (ctx, params) => write(200, (tx, orgId, p) =>
      deactivateLocation(tx, orgId, String(p.id), parseDeactivate(p.body ?? {}).destinationLocationId, ctx.requester.display))(ctx, params),
  };
}
