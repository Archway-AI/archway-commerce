import { CONSOLE_ID, ConsoleOidcConfigError, consoleVerifierSettings, type ConsoleOidcConfig, type StoreBinding } from "../../../../src/auth/console-oidc.ts";
export * from "../../../../src/auth/console-oidc.ts";

export type ConsoleOidcSettings = { enabled: false } | { enabled: true; config: ConsoleOidcConfig };

function parseBindings(raw: string | undefined): StoreBinding[] {
  let parsed: unknown;
  try { parsed = JSON.parse(raw ?? ""); } catch { throw new ConsoleOidcConfigError("CONSOLE_OIDC_STORE_BINDINGS_JSON must be a JSON array of { orgId, storeId }"); }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new ConsoleOidcConfigError("CONSOLE_OIDC_STORE_BINDINGS_JSON must bind at least one Console store");
  return parsed.map((entry: unknown, i) => {
    const { orgId, storeId } = (entry ?? {}) as Record<string, unknown>;
    if (typeof orgId !== "string" || !CONSOLE_ID.test(orgId) || typeof storeId !== "string" || !CONSOLE_ID.test(storeId)) {
      throw new ConsoleOidcConfigError(`CONSOLE_OIDC_STORE_BINDINGS_JSON[${i}] needs an orgId and a storeId`);
    }
    return { orgId, storeId };
  });
}

/**
 * Reads the Console OIDC settings. Off unless CONSOLE_OIDC_ENABLED is exactly "true"; when on, every setting must be present and valid or this
 * throws, so a misconfigured deployment fails at startup instead of falling back to another kind of sign-in.
 */
export function consoleOidcSettings(env: NodeJS.ProcessEnv = process.env): ConsoleOidcSettings {
  if (env.CONSOLE_OIDC_ENABLED !== "true") return { enabled: false };
  const verifier = consoleVerifierSettings({
    issuer: env.CONSOLE_OIDC_ISSUER, audience: env.CONSOLE_OIDC_AUDIENCE, jwksUrl: env.CONSOLE_OIDC_JWKS_URL,
  }, env);
  return { enabled: true, config: { ...verifier, bindings: parseBindings(env.CONSOLE_OIDC_STORE_BINDINGS_JSON) } };
}
