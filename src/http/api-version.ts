import type { Context } from "hono";

/**
 * The canonical Shopify API version this engine serves (`src/storefront.schema.graphql`,
 * `src/customer/customer-account.schema.graphql`, and `src/admin-graphql/schema.graphql`).
 */
export const API_VERSION = "2026-10";

/**
 * Rolling 12-month Shopify API compatibility window accepted by Storefront, Admin GraphQL,
 * Admin REST, and Customer Account routes. Every supported version is served with `2026-10`
 * behavior and returns `X-Shopify-API-Version: 2026-10`.
 */
export const SUPPORTED_API_VERSIONS: ReadonlySet<string> = new Set([
  "2026-01",
  "2026-04",
  "2026-07",
  "2026-10",
]);

export const isSupportedApiVersion = (version: string): boolean => SUPPORTED_API_VERSIONS.has(version);

export const publicApiVersions = () =>
  [...SUPPORTED_API_VERSIONS].map((handle) => ({ handle, displayName: handle, supported: true }));

/**
 * Validates the `:version` path segment against `SUPPORTED_API_VERSIONS`.
 * Sets `X-Shopify-API-Version: 2026-10` and returns `undefined` when supported;
 * otherwise returns HTTP 404 with `UNSUPPORTED_API_VERSION`.
 */
export function unsupportedVersion(c: Context): Response | undefined {
  const version = c.req.param("version") ?? "";
  if (isSupportedApiVersion(version)) {
    c.header("X-Shopify-API-Version", API_VERSION);
    return undefined;
  }
  const supported = [...SUPPORTED_API_VERSIONS];
  return c.json(
    {
      errors: [
        {
          message: `API version ${version} is not supported. Supported versions are ${supported.join(", ")} (served as ${API_VERSION}).`,
          extensions: {
            code: "UNSUPPORTED_API_VERSION",
            supportedVersion: API_VERSION,
            supportedVersions: supported,
          },
        },
      ],
    },
    404,
  );
}

/** A recorded fixture's request path with its version segment set to `API_VERSION`: four fixtures were recorded at 2026-07, and every fixture is replayed at the canonical version. */
export const atSupportedVersion = (path: string) => path.replace(/^\/api\/[^/]+\//, `/api/${API_VERSION}/`);
