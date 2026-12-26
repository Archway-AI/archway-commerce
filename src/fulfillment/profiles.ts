// Shipping profiles: Shopify's DeliveryProfile (db/0831_shipping_profiles_and_packages.sql).
//
// A product ships with at most one custom profile (cm__shipping_profile_products); a product in none ships with the shop's general profile. A zone
// prices one profile (cm__shipping_zones.profile_id); a zone with no profile prices the general profile, so every zone made before profiles keeps
// pricing every product. A profile row marked is_default names the general profile (at most one per shop): zones that point at it are the general
// profile's, and products cannot be put in it (being in no profile already means the general one).
//
// Checkout (src/fulfillment/multi-profile.ts) prices each profile in the cart against that profile's zones and adds the answers together; a cart
// with a product whose profile has no zone for the address does not ship there.
//
// Admin routes, under /admin/v1/orgs/:orgId. Each write is one governed action.
//   GET    shipping-profiles                     the shop's profiles, each with its product and zone counts
//   GET    shipping-profiles/:id                 one profile, with its product ids and zone ids
//   POST   shipping-profiles                     cm.shipping_profile.create        {name, isDefault?}
//   PATCH  shipping-profiles/:id                 cm.shipping_profile.update        {name?, isDefault?, expectedVersion?}
//   DELETE shipping-profiles/:id                 cm.shipping_profile.delete        {expectedVersion?}  (its zones and rates go with it; the general profile's row is kept)
//   PUT    shipping-profiles/:id/products        cm.shipping_profile.set_products  {productIds}  (the whole list; a product in another profile moves here)
import { randomUUIDv7 } from "node:crypto";
import { and, asc, count, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { UserError } from "../admin/input.ts";
import { configureDeliveryProfile, removeDeliveryProfile } from "./delivery-configuration.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Db, Tx } from "../db/client.ts";
import { outbox, products, shippingProfileProducts, shippingProfiles, shippingZones } from "../db/schema.ts";
import type { Executors } from "../governance/run.ts";
import { array, bool, obj, str, uuidOf } from "../orders/common.ts";

export type ProfileRow = typeof shippingProfiles.$inferSelect;
export type ProfileInput = { name?: string; isDefault?: boolean };

/** The most products one set_products call names. */
export const MAX_PROFILE_PRODUCTS = 1000;

// ---- input -------------------------------------------------------------------------------------

export function profileInput(raw: unknown, creating: boolean): ProfileInput {
  const input = obj(raw, "body");
  const out: ProfileInput = {};
  if (creating || input.name !== undefined) out.name = str(input.name, "name", 120);
  const isDefault = bool(input.isDefault, "isDefault");
  if (isDefault !== undefined) out.isDefault = isDefault;
  if (!creating && !Object.keys(out).length) throw new UserError(400, "give name or isDefault");
  return out;
}

export function productsInput(raw: unknown): { productIds: string[] } {
  const input = obj(raw, "body");
  const ids = array(input.productIds, "productIds", MAX_PROFILE_PRODUCTS).map((id, i) => uuidOf(id, `productIds[${i}]`));
  return { productIds: [...new Set(ids)] };
}

export const deleteProfileInput = (raw: unknown): Record<string, never> => {
  if (raw !== undefined && raw !== null) obj(raw, "body");
  return {};
};

// ---- reads -------------------------------------------------------------------------------------

export const profileView = (p: ProfileRow, extra: { productCount: number; zoneCount: number } | { productIds: string[]; zoneIds: string[] }) => ({
  id: p.id, name: p.name, isDefault: p.isDefault, ...extra, created: p.createdAt.toISOString(), updated: p.updatedAt.toISOString(), version: p.version,
});

export async function listProfiles(db: Db | Tx, orgId: string) {
  const rows = await db.select().from(shippingProfiles).where(eq(shippingProfiles.orgId, orgId)).orderBy(asc(shippingProfiles.name), asc(shippingProfiles.id));
  const productCounts = await db.select({ id: shippingProfileProducts.profileId, n: count() }).from(shippingProfileProducts)
    .where(eq(shippingProfileProducts.orgId, orgId)).groupBy(shippingProfileProducts.profileId);
  const zoneCounts = await db.select({ id: shippingZones.profileId, n: count() }).from(shippingZones)
    .where(and(eq(shippingZones.orgId, orgId), sql`${shippingZones.profileId} is not null`)).groupBy(shippingZones.profileId);
  const of = (list: { id: string | null; n: number }[], id: string) => list.find((r) => r.id === id)?.n ?? 0;
  return { shippingProfiles: rows.map((p) => profileView(p, { productCount: of(productCounts, p.id), zoneCount: of(zoneCounts, p.id) })) };
}

export async function getProfile(db: Db | Tx, orgId: string, id: string) {
  const [row] = await db.select().from(shippingProfiles).where(and(eq(shippingProfiles.orgId, orgId), eq(shippingProfiles.id, id)));
  if (!row) throw new UserError(404, "shipping profile not found", { field: "id", code: "NOT_FOUND" });
  const productIds = (await db.select({ id: shippingProfileProducts.productId }).from(shippingProfileProducts)
    .where(and(eq(shippingProfileProducts.orgId, orgId), eq(shippingProfileProducts.profileId, id))).orderBy(asc(shippingProfileProducts.productId))).map((r) => r.id);
  const zoneIds = (await db.select({ id: shippingZones.id }).from(shippingZones)
    .where(and(eq(shippingZones.orgId, orgId), eq(shippingZones.profileId, id))).orderBy(asc(shippingZones.position), asc(shippingZones.id))).map((r) => r.id);
  return { shippingProfile: profileView(row, { productIds, zoneIds }) };
}

/** Refuses a zone's profileId that is not one of this shop's profiles (the key is (org_id, profile_id), so another shop's id never matches). */
export async function requireProfile(tx: Tx, orgId: string, profileId: string | null | undefined): Promise<void> {
  if (!profileId) return;
  const [row] = await tx.select({ id: shippingProfiles.id }).from(shippingProfiles).where(and(eq(shippingProfiles.orgId, orgId), eq(shippingProfiles.id, profileId)));
  if (!row) throw new UserError(400, "profileId must be one of this shop's shipping profiles", { field: "profileId", code: "NOT_FOUND" });
}

// ---- writes ------------------------------------------------------------------------------------

async function lockProfile(tx: Tx, orgId: string, id: string, expectedVersion: number | null) {
  const [row] = await tx.select().from(shippingProfiles).where(and(eq(shippingProfiles.orgId, orgId), eq(shippingProfiles.id, id))).for("update");
  if (!row) throw new UserError(404, "shipping profile not found", { field: "id", code: "NOT_FOUND" });
  if (expectedVersion !== null && row.version !== expectedVersion) throw new UserError(409, `Version conflict. The current version is ${row.version}`, { field: "expectedVersion", code: "CONFLICT" });
  return row;
}

async function refuseTaken(tx: Tx, orgId: string, input: ProfileInput, self?: ProfileRow) {
  if (input.name !== undefined && input.name !== self?.name) {
    const [taken] = await tx.select({ id: shippingProfiles.id }).from(shippingProfiles).where(and(eq(shippingProfiles.orgId, orgId), eq(shippingProfiles.name, input.name)));
    if (taken) throw new UserError(409, `a shipping profile named "${input.name}" already exists`, { field: "name", code: "TAKEN" });
  }
  if (input.isDefault && !self?.isDefault) {
    const [general] = await tx.select({ id: shippingProfiles.id }).from(shippingProfiles).where(and(eq(shippingProfiles.orgId, orgId), eq(shippingProfiles.isDefault, true)));
    if (general) throw new UserError(409, "the shop already has a general (default) shipping profile", { field: "isDefault", code: "TAKEN" });
  }
}

/** Unique violations that slip past the checks above (two creates at once) answer 409, not 500. */
async function uniquely<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if ((e as { code?: string; cause?: { code?: string } }).code === "23505" || (e as { cause?: { code?: string } }).cause?.code === "23505") {
      throw new UserError(409, "a shipping profile with that name, or a general profile, already exists", { field: "name", code: "TAKEN" });
    }
    throw e;
  }
}

export async function createProfile(tx: Tx, orgId: string, input: ProfileInput, now: Date) {
  await refuseTaken(tx, orgId, input);
  const [row] = await uniquely(() => tx.insert(shippingProfiles).values({ orgId, id: randomUUIDv7(), name: input.name!, isDefault: input.isDefault ?? false, createdAt: now, updatedAt: now }).returning());
  return { shippingProfile: profileView(row, { productIds: [], zoneIds: [] }) };
}

export async function updateProfile(tx: Tx, orgId: string, id: string, expectedVersion: number | null, input: ProfileInput, now: Date) {
  const current = await lockProfile(tx, orgId, id, expectedVersion);
  await refuseTaken(tx, orgId, input, current);
  if (input.isDefault && !current.isDefault) {
    const [{ n }] = await tx.select({ n: count() }).from(shippingProfileProducts).where(and(eq(shippingProfileProducts.orgId, orgId), eq(shippingProfileProducts.profileId, id)));
    if (n) throw new UserError(409, "a profile with products cannot become the general profile: products in no profile already ship with it", { field: "isDefault", code: "INVALID" });
  }
  // The general profile's row keeps the general profile's zones: un-marking it would turn them into the zones of a custom profile with no products,
  // and every product in no profile would stop shipping to them. Its zones are moved or removed first.
  if (input.isDefault === false && current.isDefault) {
    const [{ n }] = await tx.select({ n: count() }).from(shippingZones).where(and(eq(shippingZones.orgId, orgId), eq(shippingZones.profileId, id)));
    if (n) throw new UserError(409, "the general profile still has zones: move or remove them before it stops being the general profile", { field: "isDefault", code: "INVALID" });
  }
  const [row] = await uniquely(() => tx.update(shippingProfiles).set({ ...input, updatedAt: now, version: sql`${shippingProfiles.version} + 1` })
    .where(and(eq(shippingProfiles.orgId, orgId), eq(shippingProfiles.id, id))).returning());
  return getProfile(tx, orgId, row.id);
}

/** Removes a custom profile: its zones (and their rates) and its product assignments go with it, so its products ship with the general profile. */
export async function deleteProfile(tx: Tx, orgId: string, id: string, expectedVersion: number | null) {
  const current = await lockProfile(tx, orgId, id, expectedVersion);
  if (current.isDefault) throw new UserError(409, "the general shipping profile cannot be removed", { field: "id", code: "INVALID" });
  // Its zones go with it (foreign key cascade); each is announced as deleteZone announces one (src/admin/pricing.ts).
  const zones = await tx.select({ id: shippingZones.id, name: shippingZones.name }).from(shippingZones)
    .where(and(eq(shippingZones.orgId, orgId), eq(shippingZones.profileId, id))).orderBy(asc(shippingZones.id)).for("update");
  await tx.delete(shippingProfiles).where(and(eq(shippingProfiles.orgId, orgId), eq(shippingProfiles.id, id)));
  if (zones.length) await tx.insert(outbox).values(zones.map((z) => ({ orgId, id: randomUUIDv7(), topic: "shipping_zones/delete", payload: { id: z.id, name: z.name } })));
  return { deletedId: id };
}

/** Replaces the profile's products with `productIds`. A product in another custom profile moves to this one; one left out goes back to the general profile. */
export async function setProfileProducts(tx: Tx, orgId: string, id: string, input: { productIds: string[] }) {
  const current = await lockProfile(tx, orgId, id, null);
  if (current.isDefault) throw new UserError(422, "products in no profile already ship with the general profile: put them in a custom profile instead", { field: "id", code: "INVALID" });
  const { productIds } = input;
  if (productIds.length) {
    const found = await tx.select({ id: products.id }).from(products).where(and(eq(products.orgId, orgId), inArray(products.id, productIds)));
    const missing = productIds.filter((p) => !found.some((f) => f.id === p));
    if (missing.length) throw new UserError(400, `productIds names products this shop does not have: ${missing.slice(0, 5).join(", ")}`, { field: "productIds", code: "NOT_FOUND" });
  }
  await tx.delete(shippingProfileProducts).where(and(eq(shippingProfileProducts.orgId, orgId), eq(shippingProfileProducts.profileId, id),
    productIds.length ? notInArray(shippingProfileProducts.productId, productIds) : undefined));
  if (productIds.length) {
    await tx.insert(shippingProfileProducts).values(productIds.map((productId) => ({ orgId, profileId: id, productId })))
      .onConflictDoUpdate({ target: [shippingProfileProducts.orgId, shippingProfileProducts.productId], set: { profileId: id, createdAt: sql`now()` } });
  }
  await tx.update(shippingProfiles).set({ updatedAt: sql`now()`, version: sql`${shippingProfiles.version} + 1` }).where(and(eq(shippingProfiles.orgId, orgId), eq(shippingProfiles.id, id)));
  return getProfile(tx, orgId, id);
}

// ---- executors and routes ----------------------------------------------------------------------

const text = (p: Record<string, unknown>, name: string) => p[name] as string;
const expected = (p: Record<string, unknown>) => (typeof p.expectedVersion === "number" ? p.expectedVersion : null);

export function shippingProfileExecutors(write: Write): Executors {
  return {
    "cm.shipping_profile.create": write(201, (tx, orgId, p) => createProfile(tx, orgId, profileInput(p.body, true), new Date())),
    "cm.shipping_profile.update": write(200, (tx, orgId, p) => updateProfile(tx, orgId, text(p, "id"), expected(p), profileInput(p.body, false), new Date())),
    "cm.shipping_profile.delete": write(200, removeDeliveryProfile),
    "cm.shipping_profile.configure": write(200, configureDeliveryProfile),
    "cm.shipping_profile.set_products": write(200, (tx, orgId, p) => setProfileProducts(tx, orgId, text(p, "id"), productsInput(p.body))),
  };
}

const versionOf = (body: Record<string, unknown>) => (typeof body.expectedVersion === "number" ? { expectedVersion: body.expectedVersion } : {});

export function registerShippingProfileRoutes(app: Hono, kit: AdminKit): void {
  const { org, write, read, id } = kit;
  app.get(`${org}/shipping-profiles`, read((db, orgId) => listProfiles(db, orgId)));
  app.get(`${org}/shipping-profiles/:profileId`, read((db, orgId, c) => getProfile(db, orgId, id(c, "profileId"))));
  app.post(`${org}/shipping-profiles`, write("cm.shipping_profile.create", async (_orgId, body) => { profileInput(body, true); return { body }; }));
  app.patch(`${org}/shipping-profiles/:profileId`, write("cm.shipping_profile.update", async (_orgId, body, c) => {
    const { expectedVersion: _v, ...rest } = body;
    profileInput(rest, false);
    return { id: id(c, "profileId"), body: rest, ...versionOf(body) };
  }));
  app.delete(`${org}/shipping-profiles/:profileId`, write("cm.shipping_profile.delete", async (_orgId, body, c) => ({ id: id(c, "profileId"), ...versionOf(body) })));
  app.put(`${org}/shipping-profiles/:profileId/products`, write("cm.shipping_profile.set_products", async (_orgId, body, c) => {
    productsInput(body);
    return { id: id(c, "profileId"), body };
  }));
}
