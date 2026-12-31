import { storefrontEnumValues } from "../storefront-schema.ts";
import { userError, WriteError } from "../admin/input.ts";
import { metafieldInput } from "../content/data.ts";

let cachedCountryCodes: ReadonlySet<string> | undefined;
const countryCodes = () => (cachedCountryCodes ??= storefrontEnumValues("CountryCode"));

type Address = Record<string, string | null>;
export type LocationInput = { name?: string; address?: Address; fulfillsOnlineOrders?: boolean; metafields?: unknown[] };

function record(value: unknown, field: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw userError(400, field, "Expected an object.", "INVALID");
  return value as Record<string, unknown>;
}

export function parseLocation(raw: unknown, creating: boolean): LocationInput {
  const body = record(raw, []);
  const input: LocationInput = {};
  if (creating || body.name !== undefined) {
    if (typeof body.name !== "string" || !body.name.trim() || body.name.includes("\0") || body.name.length > 255) {
      throw userError(400, ["name"], "Give a location name of 1 to 255 characters.", "INVALID");
    }
    input.name = body.name.trim();
  }
  if (creating || body.address !== undefined) {
    const address = record(body.address, ["address"]);
    if ((creating || address.countryCode !== undefined) && (typeof address.countryCode !== "string" || !countryCodes().has(address.countryCode))) {
      throw userError(400, ["address", "countryCode"], "Give a two-letter country code.", "INVALID");
    }
    input.address = {};
    for (const field of ["address1", "address2", "city", "countryCode", "phone", "provinceCode", "zip"]) {
      const value = address[field];
      if (value === undefined) continue;
      if (value !== null && (typeof value !== "string" || value.includes("\0") || value.length > 1024)) {
        throw userError(400, ["address", field], "Give a text value or null.", "INVALID");
      }
      input.address[field] = value;
    }
  }
  if (body.fulfillsOnlineOrders !== undefined) {
    if (typeof body.fulfillsOnlineOrders !== "boolean") throw userError(400, ["fulfillsOnlineOrders"], "Expected true or false.", "INVALID");
    input.fulfillsOnlineOrders = body.fulfillsOnlineOrders;
  }
  if (body.metafields !== undefined) {
    if (!Array.isArray(body.metafields) || body.metafields.length > 25) throw userError(400, ["metafields"], "Give at most 25 metafields.", "INVALID");
    input.metafields = body.metafields;
  }
  if (!Object.keys(input).length) throw userError(400, null, "Give a location field to edit.", "INVALID");
  return input;
}

export function locationMetafields(values: unknown[], id: string) {
  return values.map((field, index) => {
    const path = ["metafields", String(index)];
    try {
      return metafieldInput({ ...record(field, path), ownerId: id, ownerType: "LOCATION" }, path.join("."));
    } catch (err) {
      if (err instanceof WriteError) throw userError(400, path, err.message, "INVALID");
      throw err;
    }
  });
}

/** Shopify's locationDeactivate takes the location and, optionally, `destinationLocationId`: where the stock goes. */
export function parseDeactivate(raw: unknown): { destinationLocationId?: string } {
  const { destinationLocationId } = record(raw, []);
  if (destinationLocationId === undefined || destinationLocationId === null) return {};
  if (typeof destinationLocationId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(destinationLocationId)) {
    throw userError(400, ["destinationLocationId"], "Give the id of a location.", "INVALID");
  }
  return { destinationLocationId: destinationLocationId.toLowerCase() };
}
