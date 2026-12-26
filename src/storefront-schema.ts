import { readFileSync } from "node:fs";
import { buildSchema as buildGraphqlSchema, isEnumType, type GraphQLSchema } from "graphql";

const STOREFRONT_SCHEMA_SDL_URL = new URL("./storefront.schema.graphql", import.meta.url);
let cachedCountryCodes: ReadonlySet<string> | undefined;

/** Builds a fresh unattached Storefront GraphQL schema from the committed zero-prose SDL contract. */
export function loadStorefrontSchema(): GraphQLSchema {
  // assumeValid / assumeValidSDL: graphql 17's schema check rejects a few of Shopify's deprecated-field pairs (MediaPresentation.id vs Node.id).
  return buildGraphqlSchema(readFileSync(STOREFRONT_SCHEMA_SDL_URL, "utf8"), { assumeValid: true, assumeValidSDL: true });
}

/** Returns the set of ISO CountryCode enum values defined in the Storefront GraphQL schema. */
export function storefrontCountryCodes(): ReadonlySet<string> {
  if (!cachedCountryCodes) {
    const countryCodeType = loadStorefrontSchema().getType("CountryCode");
    if (!isEnumType(countryCodeType)) throw new Error("Storefront schema is missing CountryCode enum");
    cachedCountryCodes = new Set(countryCodeType.getValues().map((item) => item.name));
  }
  return cachedCountryCodes;
}
