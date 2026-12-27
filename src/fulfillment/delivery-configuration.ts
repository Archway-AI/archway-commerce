import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { object, readers, userError, uuid, WriteError } from "../admin/input.ts";
import { createRate, createZone } from "../admin/pricing.ts";
import { rateInput, zoneInput } from "../admin/pricing-input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { products, shippingProfiles, shippingProfileProducts, shippingRates, shippingZones, shops, variants } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { createProfile, deleteProfile, profileInput, updateProfile } from "./profiles.ts";

const { fields, list, optional, nonempty } = readers;
type Change = { associate: string[]; dissociate: string[] };
const membership = shippingProfileProducts;

// Profile membership is per product. Resolve the complete set in one read and refuse a
// request that would silently move sibling variants. Recheck under locks at execution.
async function assignments(db: Queryable, orgId: string, id: string | undefined, change: Change, lock: boolean) {
  const requested = [...change.associate, ...change.dissociate];
  if (!requested.length) return { add: [], remove: [], members: [] };
  if (new Set(requested).size !== requested.length || change.associate.length > 250 || change.dissociate.length > 250) {
    throw userError(400, ["profile"], "Provide distinct variants, at most 250 per list.", "INVALID");
  }
  const targets = db.select({ id: variants.productId }).from(variants)
    .where(and(eq(variants.orgId, orgId), inArray(variants.id, requested)));
  const query = db.select({ id: products.id }).from(products)
    .where(and(eq(products.orgId, orgId), inArray(products.id, targets))).orderBy(products.id);
  const productIds = (await (lock ? query.for("update") : query)).map(p => p.id);
  const links = await db.select({ product: membership.productId, profile: membership.profileId }).from(membership)
    .where(and(eq(membership.orgId, orgId), inArray(membership.productId, productIds)));
  const owner = new Map(links.map(link => [link.product, link.profile]));
  const members = await db.select({ product: variants.productId, variant: variants.id }).from(variants)
    .where(and(eq(variants.orgId, orgId), inArray(variants.productId, productIds))).orderBy(variants.id);
  const adding = new Set(change.associate);
  const removing = new Set(change.dissociate);
  const add = new Set<string>();
  const remove = new Set<string>();
  for (const row of members) {
    if (adding.has(row.variant)) add.add(row.product);
    else if (removing.has(row.variant)) remove.add(row.product);
    else throw userError(400, ["profile"], "Include all variants of each product in one list.", "INVALID");
  }
  if (members.length !== requested.length || [...add].some(p => remove.has(p))) {
    throw userError(400, ["profile"], "Check variant ownership and keep each product in a single list.", "INVALID");
  }
  if ([...remove].some(p => !id || owner.get(p) !== id)) {
    throw userError(400, ["profile", "variantsToDissociate"], "The product is not in this profile.", "INVALID");
  }
  return { add: [...add], remove: [...remove], members: members.map(row => ({ ...row, profile: owner.get(row.product) })) };
}

// Native zone edits and moves between profiles do not always bump the target version.
// A delete approval must also describe exactly which products, zones and rates would move or disappear.
export async function profileState(db: Queryable, orgId: string, id: string | undefined, change: Change, lock = false) {
  const shop = db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  const [settings] = await (lock ? shop.for("share") : shop);
  if (!settings) throw new WriteError(404, "Shop not found.");
  const profiles = db.select({ id: shippingProfiles.id, version: shippingProfiles.version, general: shippingProfiles.isDefault })
    .from(shippingProfiles).where(eq(shippingProfiles.orgId, orgId)).orderBy(shippingProfiles.id);
  // All profile writers take their destination lock. Lock in order before moving a product between profiles.
  const rows = await (lock ? profiles.for("update") : profiles);
  const profile = rows.find(row => row.id === id);
  if (id && !profile) throw userError(404, ["id"], "Delivery profile not found.", "NOT_FOUND");
  const { add, remove, members } = await assignments(db, orgId, id, change, lock);
  if (profile?.general && (add.length || remove.length)) {
    throw userError(400, ["profile"], "Remove products from their custom profile to use general shipping.", "INVALID");
  }
  const assigned = !id ? [] : await db.select({ product: membership.productId }).from(membership)
    .where(and(eq(membership.orgId, orgId), eq(membership.profileId, id))).orderBy(membership.productId);
  const zoneQuery = db.select({ id: shippingZones.id, version: shippingZones.version, position: shippingZones.position })
    .from(shippingZones).where(and(eq(shippingZones.orgId, orgId), or(
      id ? eq(shippingZones.profileId, id) : undefined, profile?.general ? isNull(shippingZones.profileId) : undefined,
    ))).orderBy(asc(shippingZones.id));
  const zones = !id ? [] : await (lock ? zoneQuery.for("update") : zoneQuery);
  const rateQuery = db.select({ id: shippingRates.id, version: shippingRates.version }).from(shippingRates)
    .where(and(eq(shippingRates.orgId, orgId), inArray(shippingRates.zoneId, zones.map(z => z.id)))).orderBy(shippingRates.id);
  const rates = !zones.length ? [] : await (lock ? rateQuery.for("update") : rateQuery);
  const snapshot = paramsDigest({ currency: settings.currency.trim(), profile, assigned, zones, rates, members });
  return { currency: settings.currency.trim(), snapshot, profile, add, remove, nextPosition: zones.reduce((n, z) => Math.max(n, z.position + 1), 0) };
}

function requireSnapshot(expected: unknown, current: string) {
  if (expected !== current) throw new WriteError(409, "Shipping settings or product assignments changed. Review this profile again.");
}

export async function removeDeliveryProfile(tx: Tx, orgId: string, params: Params) {
  const id = uuid(params.id, "id");
  if (params.snapshot !== undefined) {
    const current = await profileState(tx, orgId, id, { associate: [], dissociate: [] }, true);
    requireSnapshot(params.snapshot, current.snapshot);
  }
  return deleteProfile(tx, orgId, id, typeof params.expectedVersion === "number" ? params.expectedVersion : null);
}

export async function configureDeliveryProfile(tx: Tx, orgId: string, params: Params) {
  const id = params.id === undefined ? undefined : uuid(params.id, "id");
  const body = fields(object(params.body, "body"), {
    name: optional(nonempty), associate: list(uuid), dissociate: list(uuid),
    zones: list((raw, key) => {
      const { rates, ...zone } = object(raw, key);
      return { zone: zoneInput(zone), rates: list((r, k) => rateInput(object(r, k)))(rates, key + ".rates") };
    }),
  });
  const { name, zones } = body;
  if (zones.length > 250 || zones.some(z => z.rates.length > 250)) throw new WriteError(400, "Too many shipping zones or rates.");
  const current = await profileState(tx, orgId, id, body, true);
  requireSnapshot(params.snapshot, current.snapshot);
  const now = new Date();
  let profileId: string;
  if (!id) {
    profileId = (await createProfile(tx, orgId, profileInput({ name }, true), now)).shippingProfile.id;
  } else {
    if (name !== undefined) await updateProfile(tx, orgId, id, current.profile!.version, profileInput({ name }, false), now);
    else {
      if (!current.add.length && !current.remove.length && !zones.length) throw new WriteError(400, "Specify a profile change.");
      await tx.update(shippingProfiles).set({ version: sql`${shippingProfiles.version} + 1`, updatedAt: now })
        .where(and(eq(shippingProfiles.orgId, orgId), eq(shippingProfiles.id, id)));
    }
    profileId = id;
  }
  if (current.remove.length) await tx.delete(membership).where(and(
    eq(membership.orgId, orgId), eq(membership.profileId, profileId), inArray(membership.productId, current.remove),
  ));
  if (current.add.length) await tx.insert(membership).values(current.add.map(productId => ({ orgId, productId, profileId })))
    .onConflictDoUpdate({ target: [membership.orgId, membership.productId], set: { profileId, createdAt: now } });
  for (const [index, group] of zones.entries()) {
    const zone = await createZone(tx, orgId, { ...group.zone, profileId, position: current.nextPosition + index });
    for (const [position, rate] of group.rates.entries()) await createRate(tx, orgId, zone.id, { ...rate, position });
  }
  return { id: profileId };
}
