import type { Context } from "hono";

/**
 * The one API version this engine speaks, for both the Storefront API and the Customer Account API: the version of
 * `src/storefront.schema.graphql` and `src/customer/customer-account.schema.graphql`, and of Hydrogen 2026.10. There is no legacy or
 * multi-version support. Every other version, `unstable` included, is a 404.
 */
export const API_VERSION = "2026-10";

export const publicApiVersions = () => [{ handle: API_VERSION, displayName: API_VERSION, supported: true }];

/** The 404 for a request whose `:version` path segment is not `API_VERSION`; undefined when it is. */
export function unsupportedVersion(c: Context): Response | undefined {
  const version = c.req.param("version");
  if (version === API_VERSION) return undefined;
  return c.json({ errors: [{ message: `API version ${version} is not supported. The supported version is ${API_VERSION}.`, extensions: { code: "UNSUPPORTED_API_VERSION", supportedVersion: API_VERSION } }] }, 404);
}

/** A recorded fixture's request path with its version segment set to `API_VERSION`: four fixtures were recorded at 2026-07, and every fixture is replayed at the one supported version. */
export const atSupportedVersion = (path: string) => path.replace(/^\/api\/[^/]+\//, `/api/${API_VERSION}/`);
