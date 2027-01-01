// Builds the executable Storefront schema from the zero-prose GraphQL SDL contract plus our resolvers.
import { loadStorefrontSchema } from "./storefront-schema.ts";
export { loadStorefrontSchema, storefrontCountryCodes } from "./storefront-schema.ts";
import { MAX_LIST_VALUES, countListValues, limitRootLookups } from "./http/query-budget.ts";
import { rejectUnsupportedRoots } from "./http/unsupported-roots.ts";
import { isObjectType } from "graphql";
import type { GraphQLSchema } from "graphql";
import { cartResolvers } from "./cart/resolvers.ts";
import { catalogResolvers } from "./catalog/resolvers.ts";
import { contentResolvers } from "./content/resolvers.ts";
import { imageResolvers } from "./storage/image-resolvers.ts";
import type { ResolverMap } from "./context.ts";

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

export function storefrontResolvers(): ResolverMap {
  return mergeResolvers(catalogResolvers, cartResolvers, contentResolvers, imageResolvers);
}

export async function buildSchema(): Promise<GraphQLSchema> {
  const schema = loadStorefrontSchema();
  attachResolvers(schema, storefrontResolvers());
  rejectUnsupportedRoots(schema);
  countListValues(schema, MAX_LIST_VALUES.storefront);
  limitRootLookups(schema);
  return schema;
}
