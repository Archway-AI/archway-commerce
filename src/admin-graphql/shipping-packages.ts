import { userError } from "../admin/input.ts";
import { getPackage, packageInput, type PackageInput } from "../fulfillment/packages.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { parseTypedGid, weightToGrams } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned, type GenericUserError } from "./mutations.ts";

const millimeters = { MILLIMETERS: 1, CENTIMETERS: 10, METERS: 1000, INCHES: 25.4, FEET: 304.8, YARDS: 914.4 };
const kinds = { BOX: "box", ENVELOPE: "envelope", SOFT_PACK: "soft_package" } as const;
type Input = {
  name?: string | null; default?: boolean | null; type?: keyof typeof kinds | "FLAT_RATE" | null;
  weight?: { value: number; unit: string } | null;
  dimensions?: { length: number; width: number; height: number; unit: keyof typeof millimeters } | null;
};
type Operation = "shippingPackageUpdate" | "shippingPackageDelete" | "shippingPackageMakeDefault";

function changes(input: Input): PackageInput {
  const body: PackageInput = {};
  if (input.type === "FLAT_RATE") throw userError(400, ["type"], "Carrier flat-rate packaging cannot be configured as a custom package.", "INVALID");
  if (input.type != null) body.kind = kinds[input.type];
  if (input.name != null) body.name = input.name;
  if (input.default != null) body.isDefault = input.default;
  if (input.weight) {
    if (input.weight.value < 0) throw userError(400, ["weight", "value"], "Weight cannot be negative.", "INVALID");
    body.emptyWeightGrams = weightToGrams(input.weight.value, input.weight.unit);
  }
  if (input.dimensions) {
    const { length, width, height, unit } = input.dimensions;
    const scale = millimeters[unit];
    body.lengthMm = Math.round(length * scale);
    body.widthMm = Math.round(width * scale);
    body.heightMm = Math.round(height * scale);
  }
  return packageInput(body, false);
}

const paths: Record<string, string[]> = {
  lengthMm: ["dimensions", "length"], widthMm: ["dimensions", "width"], heightMm: ["dimensions", "height"],
  emptyWeightGrams: ["weight", "value"], kind: ["type"], isDefault: ["default"],
};

function failure(errors: GenericUserError[]) {
  return { deletedId: null, userErrors: errors.map(({ field, message }) => {
    const key = field?.[0];
    if (key === "id" || key === "expectedVersion") return { field: ["id"], message };
    const path = key ? paths[key] ?? field! : [];
    return { field: ["shippingPackage", ...path], message };
  }) };
}

function write(operation: Operation) {
  const deleting = operation === "shippingPackageDelete";
  const action = deleting ? "cm.package.delete" : "cm.package.update";
  return async (_: unknown, args: { id: string; shippingPackage?: Input }, ctx: AdminGraphqlCtx) => {
    try {
      const parsed = parseTypedGid(args.id, "ShippingPackageV2");
      if (parsed?.kind !== "uuid") throw userError(404, ["id"], "Package not found.", "NOT_FOUND");
      const { id } = parsed;
      const inputDigest = paramsDigest({ operation, ...args });
      const prior = await findPriorGovRequest(ctx, action);
      // An approved retry must use the submitted version, even if the package has since been deleted.
      const expectedVersion = prior?.inputDigest === inputDigest ? prior.expectedVersion : (await getPackage(ctx.db, ctx.orgId, id)).package.version;
      const params = { id, expectedVersion, inputDigest };
      const result = await runGoverned(ctx, action, deleting ? params : {
        ...params, body: operation === "shippingPackageMakeDefault" ? { isDefault: true } : changes(args.shippingPackage!),
      }, { field: ["id"] });
      if (!result.ok) return failure(result.userErrors);
      return { deletedId: deleting ? args.id : null, userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, []);
      if (!errors) throw error;
      return failure(errors);
    }
  };
}

export const shippingPackageMutationResolvers = {
  shippingPackageUpdate: write("shippingPackageUpdate"),
  shippingPackageMakeDefault: write("shippingPackageMakeDefault"),
  shippingPackageDelete: write("shippingPackageDelete"),
};
