// Creates a shop and prints its one-time owner and storefront credentials via POST /admin/v1/platform/shops.
// Usage: node scripts/create-shop.ts --name "My Shop" --handle my-shop [--currency USD] [--domain shop.example.com] [--api-url http://127.0.0.1:4318] [--token <key>] [--json]
// Env: ARCHWAY_PLATFORM_ADMIN_KEY (fallback for --token), COMMERCE_API_URL (fallback for --api-url, default http://127.0.0.1:4318).
// Never prints the platform admin token or URL credentials in stdout, stderr, or error messages.
import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { parseArgs } from "node:util";

const DEFAULT_API_URL = "http://127.0.0.1:4318";
const DEFAULT_TIMEOUT_MS = 30_000;
const HANDLE_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const COUNTRY_RE = /^[A-Z]{2}$/;
const PRINTABLE_TOKEN_RE = /^[\x21-\x7e]+$/;
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,200}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type CreateShopCommand =
  | { kind: "help" }
  | {
      kind: "create";
      apiUrl: string;
      token: string;
      name: string;
      handle: string;
      currency?: string;
      country?: string;
      domain?: string;
      idempotencyKey: string;
      json: boolean;
    };

export type CreatedShopResponse = {
  orgId: string;
  name: string;
  handle: string;
  currency?: string;
  country?: string;
  myshopifyDomain?: string;
  staffKey?: string;
  storefrontToken?: string;
  privateStorefrontToken?: string;
  [key: string]: unknown;
};

export function formatCreateShopUsage(): string {
  return `Usage: node scripts/create-shop.ts --name <name> --handle <slug> [options]

Create a shop via POST /admin/v1/platform/shops and display its one-time owner
and storefront credentials.

Required flags:
  --name <name>             Shop display name (1 to 200 characters)
  --handle <slug>           Lowercase shop handle (for example my-shop)

Options:
  --api-url <url>           Engine origin (default: COMMERCE_API_URL or ${DEFAULT_API_URL})
  --currency <code>         Three-letter ISO currency code (for example USD, EUR, CAD)
  --country <code>          Two-letter ISO country code (for example US, CA, GB)
  --domain <host>           Permanent DNS hostname sent as myshopifyDomain
  --token <key>             Platform admin key (default: ARCHWAY_PLATFORM_ADMIN_KEY)
  --idempotency-key <key>   Idempotency-Key header (default: create-<handle>)
  --json                    Print the raw JSON response
  -h, --help                Show this help message and exit
`;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

function normalizeApiUrl(raw: string | undefined): string {
  const value = raw?.trim() || DEFAULT_API_URL;
  const parsed = URL.parse(value);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new Error("--api-url must be an http or https URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("--api-url must not include credentials, query parameters, or a fragment.");
  }
  if (parsed.protocol !== "https:" && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error("--api-url must use https for non-loopback hosts (plain http is allowed only for 127.0.0.1, localhost, or [::1]).");
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, "");
}

function normalizeDomain(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\s/:@?#%\\]/.test(trimmed)) {
    throw new Error("--domain must be a bare DNS hostname such as shop.example.com.");
  }
  const host = domainToASCII(trimmed).toLowerCase().replace(/\.$/, "");
  const labels = host.split(".");
  if (isIP(host) || host.length < 3 || host.length > 253 || labels.length < 2 || labels.some((label) => !DNS_LABEL_RE.test(label))) {
    throw new Error("--domain must be a bare DNS hostname such as shop.example.com.");
  }
  return host;
}

export function parseCreateShopArgs(args: readonly string[], env: NodeJS.ProcessEnv = process.env): CreateShopCommand {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: {
      "api-url": { type: "string" },
      name: { type: "string" },
      handle: { type: "string" },
      currency: { type: "string" },
      country: { type: "string" },
      domain: { type: "string" },
      token: { type: "string" },
      "idempotency-key": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: true,
  });

  if (values.help) return { kind: "help" };
  if (positionals.length > 0) {
    throw new Error(`Unexpected positional argument: ${positionals[0]}. Run with --help for usage.`);
  }

  const name = values.name?.trim() ?? "";
  if (!name || name.length > 200) {
    throw new Error("--name is required and must be 1 to 200 characters.");
  }

  const handle = values.handle?.trim() ?? "";
  if (!handle || handle.length > 100 || !HANDLE_RE.test(handle)) {
    throw new Error("--handle is required and must be a lowercase slug (letters, digits, single hyphens).");
  }

  let currency: string | undefined;
  if (values.currency !== undefined) {
    const upper = values.currency.trim().toUpperCase();
    if (!CURRENCY_RE.test(upper)) {
      throw new Error("--currency must be a 3-letter ISO currency code (for example USD).");
    }
    currency = upper;
  }

  let country: string | undefined;
  if (values.country !== undefined) {
    const upper = values.country.trim().toUpperCase();
    if (!COUNTRY_RE.test(upper)) {
      throw new Error("--country must be a 2-letter ISO country code (for example US).");
    }
    country = upper;
  }

  const domain = values.domain !== undefined ? normalizeDomain(values.domain) : undefined;
  const apiUrl = normalizeApiUrl(values["api-url"] ?? env.COMMERCE_API_URL);

  const token = (values.token ?? env.ARCHWAY_PLATFORM_ADMIN_KEY ?? "").trim();
  if (!token) {
    throw new Error("Platform admin token is required. Pass --token <key> or set ARCHWAY_PLATFORM_ADMIN_KEY.");
  }
  if (!PRINTABLE_TOKEN_RE.test(token) || token.includes(",")) {
    throw new Error("Platform admin token must be printable ASCII without spaces or commas.");
  }

  const idempotencyKey = (values["idempotency-key"] ?? `create-${handle}`).trim();
  if (!IDEMPOTENCY_KEY_RE.test(idempotencyKey) || idempotencyKey.startsWith("module-event:")) {
    throw new Error("--idempotency-key must be 1 to 200 printable ASCII characters without reserved prefixes.");
  }

  return {
    kind: "create",
    apiUrl,
    token,
    name,
    handle,
    ...(currency ? { currency } : {}),
    ...(country ? { country } : {}),
    ...(domain ? { domain } : {}),
    idempotencyKey,
    json: Boolean(values.json),
  };
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

function extractSafeErrorDetail(rawBody: string, secret: string): string | null {
  if (!rawBody.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const candidates: unknown[] = [record.message, record.error];
  if (Array.isArray(record.userErrors) && record.userErrors[0] && typeof record.userErrors[0] === "object") {
    candidates.push((record.userErrors[0] as Record<string, unknown>).message);
  }
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      const cleaned = redactSecret(candidate.trim().replace(/\s+/g, " "), secret);
      return cleaned.slice(0, 240);
    }
  }
  return null;
}

export async function createShop(
  options: Exclude<CreateShopCommand, { kind: "help" }>,
  fetchImpl: typeof fetch = fetch,
): Promise<CreatedShopResponse> {
  const payload: Record<string, string> = {
    name: options.name,
    handle: options.handle,
  };
  if (options.currency) payload.currency = options.currency;
  if (options.country) payload.country = options.country;
  if (options.domain) payload.myshopifyDomain = options.domain;

  let response: Response;
  try {
    response = await fetchImpl(`${options.apiUrl}/admin/v1/platform/shops`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json",
        "idempotency-key": options.idempotencyKey,
      },
      body: JSON.stringify(payload),
      // Never follow redirects: a redirect must not carry the platform admin token elsewhere.
      redirect: "manual",
      signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
    });
  } catch {
    throw new Error(`Could not reach ${options.apiUrl}/admin/v1/platform/shops.`);
  }

  if (response.status >= 300 && response.status < 400) {
    throw new Error(`Engine returned HTTP ${response.status} redirect; pass the canonical engine origin in --api-url.`);
  }

  const rawBody = await response.text();
  if (!response.ok) {
    const detail = extractSafeErrorDetail(rawBody, options.token);
    if (response.status === 401) {
      throw new Error("Unauthorized (HTTP 401): check --token or ARCHWAY_PLATFORM_ADMIN_KEY.");
    }
    throw new Error(detail ? `Shop creation failed (HTTP ${response.status}): ${detail}` : `Shop creation failed (HTTP ${response.status}).`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new Error(`Engine returned HTTP ${response.status} with non-JSON response.`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || typeof (parsed as Record<string, unknown>).orgId !== "string") {
    throw new Error(`Engine returned HTTP ${response.status} without a shop orgId.`);
  }
  return parsed as CreatedShopResponse;
}

export function formatCreateShopOutput(result: CreatedShopResponse, asJson: boolean): string {
  if (asJson) return `${JSON.stringify(result, null, 2)}\n`;
  const rows: [string, unknown][] = [
    ["orgId", result.orgId],
    ["name", result.name],
    ["handle", result.handle],
    ["currency", result.currency],
    ["country", result.country],
    ["myshopifyDomain", result.myshopifyDomain],
    ["staffKey", result.staffKey],
    ["storefrontToken", result.storefrontToken],
    ["privateStorefrontToken", result.privateStorefrontToken],
  ];
  const lines = ["Shop created."];
  for (const [label, value] of rows) {
    if (typeof value === "string" && value.length > 0) {
      lines.push(`${label.padEnd(24)}${value}`);
    }
  }
  if (result.staffKey || result.storefrontToken || result.privateStorefrontToken) {
    lines.push("", "Save these credentials now: the engine returns them only once.");
  } else {
    lines.push("", "Idempotent replay: one-time credentials are returned only on initial creation.");
  }
  return `${lines.join("\n")}\n`;
}

async function main(args: readonly string[]): Promise<void> {
  const command = parseCreateShopArgs(args, process.env);
  if (command.kind === "help") {
    process.stdout.write(formatCreateShopUsage());
    return;
  }
  const created = await createShop(command);
  process.stdout.write(formatCreateShopOutput(created, command.json));
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`create-shop: ${error instanceof Error ? error.message : "failed"}\n`);
    process.exit(1);
  }
}
