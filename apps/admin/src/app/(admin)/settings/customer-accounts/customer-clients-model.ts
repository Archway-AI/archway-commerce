import { parseUrlLines } from "../../../../lib/apps.ts";

export type CustomerClientKind = "public" | "confidential";

export const DEFAULT_CUSTOMER_CLIENT_SCOPES = ["openid", "email", "customer-account-api:full"] as const;

export const OPTIONAL_CUSTOMER_CLIENT_SCOPES = [
  {
    scope: "customer-account-mcp-api:full",
    label: "Customer Account MCP",
    help: "Allows this client to call the Customer Accounts MCP server on behalf of a signed-in buyer.",
  },
  {
    scope: "dev.ucp.shopping.order:read",
    label: "UCP Order read",
    help: "Allows this client to read a signed-in buyer's orders through the UCP Order MCP tool.",
  },
] as const;

const ALL_ALLOWED_SCOPES: ReadonlySet<string> = new Set([
  ...DEFAULT_CUSTOMER_CLIENT_SCOPES,
  ...OPTIONAL_CUSTOMER_CLIENT_SCOPES.map((item) => item.scope),
]);

const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export type CustomerAccountClientCreatePayload = {
  public: boolean;
  redirectUris: string[];
  clientId?: string;
  scopes: string[];
};

export type CustomerAccountClientCreateResponse = {
  clientId: string;
  clientSecret: string | null;
  redirectUris: string[];
};

export type CustomerAccountClientUpdateResponse = {
  redirectUris: string[];
};

export function isValidCustomerRedirectUri(value: string): boolean {
  if (!value || value.length > 2048) return false;
  try {
    const url = new URL(value);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
    return (url.protocol === "https:" || (url.protocol === "http:" && local)) && !url.hash && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function parseCustomerRedirectUris(text: string): { ok: true; redirectUris: string[] } | { ok: false; error: string } {
  const uris = parseUrlLines(text);
  if (uris.length === 0) {
    return { ok: false, error: "Enter at least one redirect URI." };
  }
  if (uris.length > 20) {
    return { ok: false, error: "Enter at most 20 redirect URIs." };
  }
  const invalid = uris.find((uri) => !isValidCustomerRedirectUri(uri));
  if (invalid) {
    return {
      ok: false,
      error: `Invalid redirect URI "${invalid}". Use https:// (or http://localhost for local development) with no fragment or credentials.`,
    };
  }
  return { ok: true, redirectUris: uris };
}

export function buildCreateCustomerClientPayload(input: {
  kind: CustomerClientKind;
  redirectUrisText: string;
  clientId?: string;
  optionalScopes?: readonly string[];
}): { ok: true; body: CustomerAccountClientCreatePayload } | { ok: false; error: string } {
  const parsedUris = parseCustomerRedirectUris(input.redirectUrisText);
  if (!parsedUris.ok) return parsedUris;

  const trimmedId = input.clientId?.trim() ?? "";
  if (trimmedId && !CLIENT_ID_RE.test(trimmedId)) {
    return { ok: false, error: "Client ID must be 8 to 64 letters, digits, hyphens, or underscores." };
  }

  const extras = (input.optionalScopes ?? []).filter((scope) => ALL_ALLOWED_SCOPES.has(scope));
  const scopes = [...new Set([...DEFAULT_CUSTOMER_CLIENT_SCOPES, ...extras])];

  return {
    ok: true,
    body: {
      public: input.kind === "public",
      redirectUris: parsedUris.redirectUris,
      ...(trimmedId ? { clientId: trimmedId } : {}),
      scopes,
    },
  };
}

export function buildUpdateCustomerClientPayload(
  redirectUrisText: string,
): { ok: true; body: { redirectUris: string[] } } | { ok: false; error: string } {
  const parsedUris = parseCustomerRedirectUris(redirectUrisText);
  if (!parsedUris.ok) return parsedUris;
  return { ok: true, body: { redirectUris: parsedUris.redirectUris } };
}
