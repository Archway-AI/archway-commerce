import { readFileSync } from "node:fs";
import { buildSchema as buildGraphqlSchema, type GraphQLSchema } from "graphql";

const STOREFRONT_SCHEMA_SDL_URL = new URL("./storefront.schema.graphql", import.meta.url);
let cachedSdl: string | undefined;
const enumCache = new Map<string, ReadonlySet<string>>();

function storefrontSdl(): string {
  return (cachedSdl ??= readFileSync(STOREFRONT_SCHEMA_SDL_URL, "utf8"));
}

/** Builds a fresh unattached Storefront GraphQL schema from the committed zero-prose SDL contract. */
export function loadStorefrontSchema(): GraphQLSchema {
  // assumeValid / assumeValidSDL: graphql 17's schema check rejects a few of Shopify's deprecated-field pairs (MediaPresentation.id vs Node.id).
  return buildGraphqlSchema(storefrontSdl(), { assumeValid: true, assumeValidSDL: true });
}

/** Extracts enum value names directly from the cached Storefront SDL without running buildSchema(). */
export function storefrontEnumValues(enumName: string, options: { includeDeprecated?: boolean } = {}): ReadonlySet<string> {
  const includeDeprecated = options.includeDeprecated ?? true;
  const cacheKey = `${enumName}:${includeDeprecated ? "all" : "active"}`;
  const cached = enumCache.get(cacheKey);
  if (cached) return cached;
  const escaped = enumName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\n)\\s*enum\\s+${escaped}\\b[^{]*\\{([^}]*)\\}`).exec(storefrontSdl());
  if (!match) throw new Error(`Storefront schema is missing ${enumName} enum`);
  const values = new Set<string>();
  for (const rawLine of match[1]!.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line || (!includeDeprecated && /@deprecated\b/.test(line))) continue;
    const token = /^([_A-Za-z][_0-9A-Za-z]*)/.exec(line)?.[1];
    if (token) values.add(token);
  }
  enumCache.set(cacheKey, values);
  return values;
}

/** Returns the set of ISO CountryCode enum values defined in the Storefront GraphQL schema. */
export function storefrontCountryCodes(): ReadonlySet<string> {
  return storefrontEnumValues("CountryCode");
}
