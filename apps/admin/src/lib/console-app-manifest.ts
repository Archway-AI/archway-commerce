import { parseStrictCanonicalHttpsUrl } from "@archwayai/console-kit/http";
import { validateConsoleAppManifest, type ConsoleAppManifest } from "@archwayai/console-kit/manifest";
import rawManifest from "../../../../console-app.manifest.json" with { type: "json" };

function assertValidManifest(input: unknown, allowLoopbackHttp: boolean): ConsoleAppManifest {
  const result = validateConsoleAppManifest(input, { allowLoopbackHttp });
  if (!result.ok) {
    const details = result.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    throw new Error(`Invalid Archway Commerce console-app.manifest.json: ${details}`);
  }
  return result.manifest;
}

/** Static canonical `archway.console-app.v1` descriptor checked into the repository root. */
export const COMMERCE_CONSOLE_APP_MANIFEST: ConsoleAppManifest = assertValidManifest(rawManifest, false);

function canonicalSurfaceUrl(raw: string | undefined, allowLoopbackHttp: boolean): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const parsed = parseStrictCanonicalHttpsUrl(trimmed, { allowLoopbackHttp, maxLength: 512 });
  if (!parsed) return null;
  const path = parsed.pathname.replace(/\/+$/, "");
  return path ? `${parsed.origin}${path}` : parsed.origin;
}

/**
 * Resolves the discovery descriptor for `GET /.well-known/archway-console-app.json`.
 * Valid canonical `COMMERCE_ADMIN_PUBLIC_URL` and `COMMERCE_ENGINE_URL` overrides update `studioUrl`
 * and `apiBaseUrl`; malformed values are ignored so discovery stays valid.
 */
export function resolveCommerceConsoleAppManifest(env: NodeJS.ProcessEnv = process.env): ConsoleAppManifest {
  const allowLoopbackHttp = env.NODE_ENV !== "production" && env.CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP === "true";
  const studioUrl = canonicalSurfaceUrl(env.COMMERCE_ADMIN_PUBLIC_URL, allowLoopbackHttp);
  const apiBaseUrl = canonicalSurfaceUrl(env.COMMERCE_ENGINE_URL, allowLoopbackHttp);
  if (!studioUrl && !apiBaseUrl) return COMMERCE_CONSOLE_APP_MANIFEST;
  const candidate = {
    ...COMMERCE_CONSOLE_APP_MANIFEST,
    surfaces: {
      ...COMMERCE_CONSOLE_APP_MANIFEST.surfaces,
      ...(studioUrl ? { studioUrl } : {}),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
    },
  };
  const checked = validateConsoleAppManifest(candidate, { allowLoopbackHttp });
  return checked.ok ? checked.manifest : COMMERCE_CONSOLE_APP_MANIFEST;
}
