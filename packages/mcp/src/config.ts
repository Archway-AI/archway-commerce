// Credentials are server configuration only. Never log them or ask callers to put them in tool arguments.
export const TOOLSETS = ["core", "catalog", "orders", "customers", "discounts", "content", "analytics", "settings", "all"] as const;
export type Toolset = (typeof TOOLSETS)[number];

type ShopifyConnection = { shopDomain: string } & ({ accessToken: string } | { clientId: string; clientSecret: string });
export type Config = {
  /** The engine's origin, e.g. https://commerce.example.com (no path). */
  apiUrl: string;
  orgId: string;
  agentKey: string;
  /** Optional, pinned to this server's one configured org and Shopify source. */
  shopify?: ShopifyConnection;
  /** The bearer the HTTP transport asks of its own callers (required unless it listens on loopback only). */
  httpToken?: string;
  /** Milliseconds before a call to the engine is abandoned. */
  timeoutMs: number;
  /** Which tools to list; every tool when unset. */
  toolsets?: Toolset[];
  /** Only the read-only tools. */
  readOnly?: boolean;
};

export class ConfigError extends Error {}

/** A comma-separated toolset list, as `--toolsets` and ARCHWAY_MCP_TOOLSETS take it. */
export function parseToolsets(csv: string): Toolset[] {
  const names = csv.split(",").map((n) => n.trim().toLowerCase()).filter(Boolean);
  const unknown = names.filter((n) => !(TOOLSETS as readonly string[]).includes(n));
  if (unknown.length || !names.length) throw new ConfigError(`Unknown toolset ${unknown.join(", ") || "(none given)"}: choose from ${TOOLSETS.join(", ")}`);
  return [...new Set(names)] as Toolset[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_KEY = /^cmk_[A-Za-z0-9_-]{43}$/;

function shopifyConnection(env: NodeJS.ProcessEnv): ShopifyConnection | undefined {
  const shopDomain = env.SHOPIFY_IMPORT_SHOP?.trim().toLowerCase();
  if (!shopDomain) return undefined;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shopDomain)) {
    throw new ConfigError("SHOPIFY_IMPORT_SHOP must be a myshopify.com domain");
  }
  const { SHOPIFY_ADMIN_ACCESS_TOKEN: accessToken, SHOPIFY_CLIENT_ID: clientId, SHOPIFY_CLIENT_SECRET: clientSecret } = env;
  if (accessToken && clientId === undefined && clientSecret === undefined) return { shopDomain, accessToken };
  if (clientId && clientSecret && accessToken === undefined) return { shopDomain, clientId, clientSecret };
  throw new ConfigError("Configure either a Shopify Admin token or both Shopify client credentials");
}

export function configFromEnv(env: NodeJS.ProcessEnv): Config {
  const missing = ["ARCHWAY_API_URL", "ARCHWAY_ORG_ID", "ARCHWAY_AGENT_KEY"].filter((k) => !env[k]);
  if (missing.length) throw new ConfigError(`Set ${missing.join(", ")}`);
  const apiUrl = env.ARCHWAY_API_URL!.replace(/\/+$/, "");
  let url: URL;
  try { url = new URL(apiUrl); } catch { throw new ConfigError("ARCHWAY_API_URL must be a URL"); }
  // The agent key rides on every call: plain http is for an engine on this machine only.
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) {
    throw new ConfigError("ARCHWAY_API_URL must be https (plain http only to 127.0.0.1 or localhost)");
  }
  if (!UUID.test(env.ARCHWAY_ORG_ID!)) throw new ConfigError("ARCHWAY_ORG_ID must be a UUID");
  // Never print the value, only that it is wrong.
  if (!AGENT_KEY.test(env.ARCHWAY_AGENT_KEY!)) throw new ConfigError("ARCHWAY_AGENT_KEY is not an Archway key (cmk_ and 43 characters)");
  const timeoutMs = env.ARCHWAY_TIMEOUT_MS ? Number(env.ARCHWAY_TIMEOUT_MS) : 20_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 100) throw new ConfigError("ARCHWAY_TIMEOUT_MS must be a number of milliseconds");
  const shopify = shopifyConnection(env);
  if (shopify && (url.username || url.password || url.pathname !== "/" || url.search || url.hash)) {
    throw new ConfigError("The Shopify preview requires ARCHWAY_API_URL to be an origin");
  }
  const readOnly = env.ARCHWAY_MCP_READ_ONLY;
  if (readOnly !== undefined && readOnly !== "" && readOnly !== "0" && readOnly !== "1") throw new ConfigError("ARCHWAY_MCP_READ_ONLY must be 1 or 0");
  return {
    apiUrl, ...(shopify ? { shopify } : {}), orgId: env.ARCHWAY_ORG_ID!.toLowerCase(), agentKey: env.ARCHWAY_AGENT_KEY!, httpToken: env.ARCHWAY_MCP_TOKEN || undefined, timeoutMs,
    toolsets: env.ARCHWAY_MCP_TOOLSETS ? parseToolsets(env.ARCHWAY_MCP_TOOLSETS) : undefined, readOnly: readOnly === "1",
  };
}
