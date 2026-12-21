// Packages: the shop's boxes, envelopes and soft packages (db/0831_shipping_profiles_and_packages.sql). The default package is what checkout packs
// a live-rate parcel in (src/fulfillment/live-rates.ts buildCheckoutParcels): its empty weight is added to the items', and its size is the parcel's
// when the items do not say theirs. At most one package is the default; making another the default takes the mark from the old one.
//
// Admin routes, under /admin/v1/orgs/:orgId. Each write is one governed action.
//   GET    packages          the shop's packages
//   GET    packages/:id      one package
//   POST   packages          cm.package.create  {name, kind?, lengthMm, widthMm, heightMm, emptyWeightGrams?, isDefault?}
//   PATCH  packages/:id      cm.package.update  {name?, kind?, lengthMm?, widthMm?, heightMm?, emptyWeightGrams?, isDefault?, expectedVersion?}
//   DELETE packages/:id      cm.package.delete  {expectedVersion?}
import { randomUUIDv7 } from "node:crypto";
import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { UserError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Db, Tx } from "../db/client.ts";
import { packages } from "../db/schema.ts";
import type { PackageKind } from "../db/schema.ts";
import type { Executors } from "../governance/run.ts";
import { bool, int, obj, str } from "../orders/common.ts";

export type PackageRow = typeof packages.$inferSelect;
export const PACKAGE_KINDS: readonly PackageKind[] = ["box", "envelope", "soft_package"];
/** The longest side, in millimetres, a package or a variant may have (db/0831's CHECKs). */
export const MAX_SIDE_MM = 5000;
export const MAX_EMPTY_WEIGHT_GRAMS = 100_000;

export type PackageInput = { name?: string; kind?: PackageKind; lengthMm?: number; widthMm?: number; heightMm?: number; emptyWeightGrams?: number; isDefault?: boolean };

export function packageInput(raw: unknown, creating: boolean): PackageInput {
  const input = obj(raw, "body");
  const out: PackageInput = {};
  if (creating || input.name !== undefined) out.name = str(input.name, "name", 120);
  if (input.kind !== undefined) {
    if (!PACKAGE_KINDS.includes(input.kind as PackageKind)) throw new UserError(400, `kind must be one of ${PACKAGE_KINDS.join(", ")}`, { field: "kind", code: "INVALID" });
    out.kind = input.kind as PackageKind;
  }
  for (const side of ["lengthMm", "widthMm", "heightMm"] as const) {
    if (creating || input[side] !== undefined) out[side] = int(input[side], side, 1, MAX_SIDE_MM);
  }
  if (input.emptyWeightGrams !== undefined) out.emptyWeightGrams = int(input.emptyWeightGrams, "emptyWeightGrams", 0, MAX_EMPTY_WEIGHT_GRAMS);
  const isDefault = bool(input.isDefault, "isDefault");
  if (isDefault !== undefined) out.isDefault = isDefault;
  if (!creating && !Object.keys(out).length) throw new UserError(400, "give name, kind, lengthMm, widthMm, heightMm, emptyWeightGrams or isDefault");
  return out;
}

export const packageView = (p: PackageRow) => ({
  id: p.id, name: p.name, kind: p.kind, lengthMm: p.lengthMm, widthMm: p.widthMm, heightMm: p.heightMm, emptyWeightGrams: p.emptyWeightGrams,
  isDefault: p.isDefault, created: p.createdAt.toISOString(), updated: p.updatedAt.toISOString(), version: p.version,
});

export async function listPackages(db: Db | Tx, orgId: string) {
  const rows = await db.select().from(packages).where(eq(packages.orgId, orgId)).orderBy(desc(packages.isDefault), asc(packages.name), asc(packages.id));
  return { packages: rows.map(packageView) };
}

export async function getPackage(db: Db | Tx, orgId: string, id: string) {
  const [row] = await db.select().from(packages).where(and(eq(packages.orgId, orgId), eq(packages.id, id)));
  if (!row) throw new UserError(404, "package not found", { field: "id", code: "NOT_FOUND" });
  return { package: packageView(row) };
}

async function lockPackage(tx: Tx, orgId: string, id: string, expectedVersion: number | null) {
  const [row] = await tx.select().from(packages).where(and(eq(packages.orgId, orgId), eq(packages.id, id))).for("update");
  if (!row) throw new UserError(404, "package not found", { field: "id", code: "NOT_FOUND" });
  if (expectedVersion !== null && row.version !== expectedVersion) throw new UserError(409, `Version conflict. The current version is ${row.version}`, { field: "expectedVersion", code: "CONFLICT" });
  return row;
}

async function refuseName(tx: Tx, orgId: string, name: string | undefined, self?: PackageRow) {
  if (name === undefined || name === self?.name) return;
  const [taken] = await tx.select({ id: packages.id }).from(packages).where(and(eq(packages.orgId, orgId), eq(packages.name, name)));
  if (taken) throw new UserError(409, `a package named "${name}" already exists`, { field: "name", code: "TAKEN" });
}

/** The shop's default package loses its mark (under its row lock), so `id` can take it. */
async function clearDefault(tx: Tx, orgId: string, id: string | null, now: Date) {
  await tx.update(packages).set({ isDefault: false, updatedAt: now, version: sql`${packages.version} + 1` })
    .where(and(eq(packages.orgId, orgId), eq(packages.isDefault, true), id ? ne(packages.id, id) : undefined));
}

async function uniquely<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if ((e as { code?: string }).code === "23505" || (e as { cause?: { code?: string } }).cause?.code === "23505") {
      throw new UserError(409, "a package with that name, or a default package, already exists", { field: "name", code: "TAKEN" });
    }
    throw e;
  }
}

export async function createPackage(tx: Tx, orgId: string, input: PackageInput, now: Date) {
  await refuseName(tx, orgId, input.name);
  if (input.isDefault) await clearDefault(tx, orgId, null, now);
  const [row] = await uniquely(() => tx.insert(packages).values({
    orgId, id: randomUUIDv7(), name: input.name!, kind: input.kind ?? "box", lengthMm: input.lengthMm!, widthMm: input.widthMm!, heightMm: input.heightMm!,
    emptyWeightGrams: input.emptyWeightGrams ?? 0, isDefault: input.isDefault ?? false, createdAt: now, updatedAt: now,
  }).returning());
  return { package: packageView(row) };
}

export async function updatePackage(tx: Tx, orgId: string, id: string, expectedVersion: number | null, input: PackageInput, now: Date) {
  const current = await lockPackage(tx, orgId, id, expectedVersion);
  await refuseName(tx, orgId, input.name, current);
  if (input.isDefault && !current.isDefault) await clearDefault(tx, orgId, id, now);
  const [row] = await uniquely(() => tx.update(packages).set({ ...input, updatedAt: now, version: sql`${packages.version} + 1` })
    .where(and(eq(packages.orgId, orgId), eq(packages.id, id))).returning());
  return { package: packageView(row) };
}

export async function deletePackage(tx: Tx, orgId: string, id: string, expectedVersion: number | null) {
  await lockPackage(tx, orgId, id, expectedVersion);
  await tx.delete(packages).where(and(eq(packages.orgId, orgId), eq(packages.id, id)));
  return { deletedId: id };
}

const text = (p: Record<string, unknown>, name: string) => p[name] as string;
const expected = (p: Record<string, unknown>) => (typeof p.expectedVersion === "number" ? p.expectedVersion : null);

export function packageExecutors(write: Write): Executors {
  return {
    "cm.package.create": write(201, (tx, orgId, p) => createPackage(tx, orgId, packageInput(p.body, true), new Date())),
    "cm.package.update": write(200, (tx, orgId, p) => updatePackage(tx, orgId, text(p, "id"), expected(p), packageInput(p.body, false), new Date())),
    "cm.package.delete": write(200, (tx, orgId, p) => deletePackage(tx, orgId, text(p, "id"), expected(p))),
  };
}

const versionOf = (body: Record<string, unknown>) => (typeof body.expectedVersion === "number" ? { expectedVersion: body.expectedVersion } : {});

export function registerPackageRoutes(app: Hono, kit: AdminKit): void {
  const { org, write, read, id } = kit;
  app.get(`${org}/packages`, read((db, orgId) => listPackages(db, orgId)));
  app.get(`${org}/packages/:packageId`, read((db, orgId, c) => getPackage(db, orgId, id(c, "packageId"))));
  app.post(`${org}/packages`, write("cm.package.create", async (_orgId, body) => { packageInput(body, true); return { body }; }));
  app.patch(`${org}/packages/:packageId`, write("cm.package.update", async (_orgId, body, c) => {
    const { expectedVersion: _v, ...rest } = body;
    packageInput(rest, false);
    return { id: id(c, "packageId"), body: rest, ...versionOf(body) };
  }));
  app.delete(`${org}/packages/:packageId`, write("cm.package.delete", async (_orgId, body, c) => ({ id: id(c, "packageId"), ...versionOf(body) })));
}
