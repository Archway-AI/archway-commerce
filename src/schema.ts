// Builds the executable Storefront schema from the zero-prose GraphQL SDL contract plus our resolvers.
import { readFileSync } from "node:fs";
import { MAX_LIST_VALUES, countListValues, limitRootLookups } from "./http/query-budget.ts";
import { buildSchema as buildGraphqlSchema, isEnumType, isObjectType } from "graphql";
import type { GraphQLSchema } from "graphql";
import { cartResolvers } from "./cart/resolvers.ts";
import { catalogResolvers } from "./catalog/resolvers.ts";
import { contentResolvers } from "./content/resolvers.ts";
import { imageResolvers } from "./storage/image-resolvers.ts";
import type { ResolverMap } from "./context.ts";

const STOREFRONT_SCHEMA_SDL_URL = new URL("./storefront.schema.graphql", import.meta.url);
let cachedCountryCodes: ReadonlySet<string> | undefined;

// Field-level merge: later maps win over earlier ones.
export function mergeResolvers(...maps: ResolverMap[]): ResolverMap {
  const out: ResolverMap = {};
  for (const map of maps) for (const [type, fields] of Object.entries(map)) out[type] = { ...out[type], ...fields };
  return out;
}

export function attachResolvers(schema: GraphQLSchema, resolvers: ResolverMap): void {
  for (const [typeName, fields] of Object.entries(resolvers)) {
    const type = schema.getType(typeName);
    if (!isObjectType(type)) throw new Error(`Resolver map names ${typeName}, which is not an object type in the Storefront schema`);
    const known = type.getFields();
    for (const [fieldName, resolve] of Object.entries(fields)) {
      if (!known[fieldName]) throw new Error(`Resolver map names ${typeName}.${fieldName}, which is not in the Storefront schema`);
      known[fieldName].resolve = resolve;
    }
  }
}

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

export function storefrontResolvers(): ResolverMap {
  return mergeResolvers(catalogResolvers, cartResolvers, contentResolvers, imageResolvers);
}

export async function buildSchema(): Promise<GraphQLSchema> {
  const schema = loadStorefrontSchema();
  attachResolvers(schema, storefrontResolvers());
  countListValues(schema, MAX_LIST_VALUES.storefront);
  limitRootLookups(schema);
  return schema;
}
