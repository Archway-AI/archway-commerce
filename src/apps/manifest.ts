// Unified `archway.app.v1` manifest parser, validator, Commerce install planner,
// and SHA-pinned upgrade capability-diff engine.
// Aligns with Console `sql/0016` slug rules, `archway.console-app.v1`, and Commerce's
// scopes, webhook catalogue, Wasm function targets, checkout blocks, pixels, and metafields.
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { OWNER_TYPES } from "../content/data.ts";
import { parseType } from "../content/values.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { isPublicAddress, isPublicHost } from "../events/egress.ts";
import { functionMetadata, type FunctionUiInput } from "../functions/ui.ts";
import { CART_TRANSFORM_TARGET } from "../functions/targets.ts";
import { isScopeHandle } from "./scopes.ts";

export const APP_MANIFEST_SCHEMA = "archway.app.v1" as const;
export const CONSOLE_GROUPS = ["sell", "engage", "data", "run"] as const;
export const CONSOLE_ROLES = ["owner", "admin", "member", "viewer"] as const;
export const STORE_SCOPES = ["required", "optional"] as const;
export const COMMERCE_FUNCTION_TARGETS = [
  "cart.lines.discounts.generate.run",
  "cart.delivery-options.discounts.generate.run",
  "purchase.delivery-customization.run",
  "purchase.payment-customization.run",
] as const;
export const DISCOUNT_CLASSES = ["PRODUCT", "ORDER", "SHIPPING"] as const;
export const ESTATE_HOSTS = [
  "commerce",
  "subscriptions",
  "convert",
  "campaigns",
  "reviews",
  "helpdesk",
  "connections",
  "attribution",
  "flows",
  "action-ledger",
  "agent",
] as const;

export type ConsoleGroup = (typeof CONSOLE_GROUPS)[number];
export type ConsoleRole = (typeof CONSOLE_ROLES)[number];
export type StoreScope = (typeof STORE_SCOPES)[number];
export type CommerceFunctionTarget = (typeof COMMERCE_FUNCTION_TARGETS)[number];
export type EstateHost = (typeof ESTATE_HOSTS)[number];

export type ConsoleSurfaceSpec = {
  group: ConsoleGroup;
  storeScope: StoreScope;
  studioUrl: string;
  redirectUris: string[];
  allowedRoles: ConsoleRole[];
  deepLinks?: Record<string, string>;
};

export type CommerceFunctionSpec = {
  handle: string;
  title: string;
  description?: string | null;
  ui?: FunctionUiInput;
  target: CommerceFunctionTarget;
  discountClasses?: ("PRODUCT" | "ORDER" | "SHIPPING")[];
  wasm: string;
  sha256: string;
  inputQuery: string;
  exportName?: string;
  defaultConfiguration?: Record<string, unknown>;
};

export type CommercePixelSpec = {
  handle: string;
  title: string;
  source: string;
  sha256: string;
  allowedDomains?: string[];
  cookieNames?: string[];
};

export type CommerceMetafieldSpec = {
  ownerType: (typeof OWNER_TYPES)[number];
  key: string;
  type: string;
  name: string;
  description?: string;
  storefrontAccess?: boolean;
};

export type CommerceExtensionSpec = {
  required: boolean;
  oauth?: {
    appUrl: string;
    redirectUrls: string[];
    complianceUrls?: {
      customersDataRequest?: string;
      customersRedact?: string;
      shopRedact?: string;
    };
    scopes: string[];
  };
  webhooks?: { topic: string; path: string }[];
  functions?: CommerceFunctionSpec[];
  checkoutBlocks?: string[];
  pixels?: CommercePixelSpec[];
  metafields?: CommerceMetafieldSpec[];
};

export type GenericHostExtensionSpec = {
  required: boolean;
  scopes?: string[];
  events?: string[];
  configFragments?: string[];
};

export type AgentExtensionSpec = {
  required: boolean;
  mcpUrl?: string;
  skills?: string[];
};

export type ArchwayAppManifest = {
  schema: typeof APP_MANIFEST_SCHEMA;
  slug: string;
  name: string;
  version: string;
  description: string;
  developer: { name: string; url?: string };
  homepage?: string;
  icon?: string;
  console?: ConsoleSurfaceSpec;
  extends: {
    commerce?: CommerceExtensionSpec;
    subscriptions?: GenericHostExtensionSpec;
    convert?: GenericHostExtensionSpec;
    campaigns?: GenericHostExtensionSpec;
    reviews?: GenericHostExtensionSpec;
    helpdesk?: GenericHostExtensionSpec;
    connections?: GenericHostExtensionSpec;
    attribution?: GenericHostExtensionSpec;
    flows?: GenericHostExtensionSpec;
    "action-ledger"?: GenericHostExtensionSpec;
    agent?: AgentExtensionSpec;
  };
};

export type ParsedGithubSource = {
  kind: "github";
  owner: string;
  repo: string;
  ref: string;
  subpath: string | null;
  repoFullName: string;
  canonicalSpec: string;
  resolveCommitUrl: string;
  rawFileUrl: (pinnedSha: string, relPath: string) => string;
  treeTail?: readonly string[];
};

export type ParsedAppSource =
  | ParsedGithubSource
  | {
      kind: "url";
      manifestUrl: string;
      origin: string;
      canonicalSpec: string;
      resolveAssetUrl: (assetRef: string) => string;
    };

const GITHUB_OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/;
const GIT_REF = /^[A-Za-z0-9._/-]{1,128}$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/i;
// Matches Console sql/0016_console_app_slug_format_check.sql verbatim.
const SLUG_RE = /^[a-z][a-z0-9_-]{1,63}$/;
const HANDLE_RE = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const METAFIELD_KEY_RE = /^[A-Za-z0-9_-]{2,64}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const WEBHOOK_PATH_RE = /^\/[^\s?#]*$/;
const RESERVED_SLUGS = new Set([
  "commerce", "subscriptions", "reviews", "convert", "crm", "campaigns", "helpdesk",
  "connections", "attribution", "flows", "action-ledger", "links", "content", "pixel",
  "console", "admin", "api", "settings", "stores", "auth",
]);
const CATALOGUE_TOPICS = new Set<string>(Object.keys(EVENT_CATALOGUE));
const VALID_OWNER_TYPES = new Set<string>(OWNER_TYPES);

export function assertSafeRelativePath(relPath: string): string {
  const normalized = relPath.trim();
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.startsWith("\\") ||
    normalized.includes("\\") ||
    normalized.includes("?") ||
    normalized.includes("#")
  ) {
    throw new Error(`Invalid relative asset path "${relPath}": must be a clean repo-relative path`);
  }
  const parts = normalized.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || /[\u0000-\u001f]/.test(p) || /%2e|%2f|%5c/i.test(p))) {
    throw new Error(`Invalid relative asset path "${relPath}": path traversal or control characters rejected`);
  }
  return parts.join("/");
}

export function isPublicHttpsUrl(raw: string, opts: { allowInsecure?: boolean } = {}): URL | null {
  const parsed = URL.parse(raw.trim());
  if (!parsed || parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (opts.allowInsecure && (parsed.protocol === "http:" || parsed.protocol === "https:")) {
    return parsed;
  }
  if (parsed.protocol !== "https:") return null;
  if (isIP(host) !== 0) {
    return isPublicAddress(host) ? parsed : null;
  }
  return isPublicHost(host) ? parsed : null;
}

const MAX_SUBPATH_LEN = 256;
const MAX_SUBPATH_SEGMENTS = 12;
const SIMPLE_REF_HINT = /^(?:HEAD|main|master|v?\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.-]+)?|[0-9a-f]{40})$/i;

export function assertSafeSubpath(subpath: string): string {
  const clean = assertSafeRelativePath(subpath);
  if (clean.length > MAX_SUBPATH_LEN) {
    throw new Error(`Invalid repository subpath "${subpath}": exceeds ${MAX_SUBPATH_LEN} characters`);
  }
  const parts = clean.split("/");
  if (parts.length > MAX_SUBPATH_SEGMENTS) {
    throw new Error(`Invalid repository subpath "${subpath}": too many path segments`);
  }
  if (parts.some((p) => p.toLowerCase() === ".git" || /%2e|%2f|%5c/i.test(p))) {
    throw new Error(`Invalid repository subpath "${subpath}": forbidden path segment`);
  }
  return clean;
}

function assertCleanRawUrlPath(raw: string): void {
  const schemeIdx = raw.indexOf("://");
  if (schemeIdx < 0) return;
  const afterScheme = raw.slice(schemeIdx + 3);
  const slashIdx = afterScheme.indexOf("/");
  if (slashIdx < 0) return;
  const rawPath = afterScheme.slice(slashIdx).split(/[?#]/, 1)[0] ?? "";
  if (rawPath.includes("\\")) {
    throw new Error(`Invalid backslash in source URL "${raw}"`);
  }
  for (const seg of rawPath.split("/")) {
    if (!seg) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      throw new Error(`Invalid percent-encoding in source URL "${raw}"`);
    }
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || /[\u0000-\u001f]/.test(decoded)) {
      throw new Error(`Path traversal rejected in source URL "${raw}"`);
    }
  }
}

export function parseAppSource(input: string, opts: { allowInsecure?: boolean } = {}): ParsedAppSource {
  const raw = input.trim();
  if (!raw || raw.length > 512) {
    throw new Error("Provide a GitHub repo (owner/repo[/subpath][@ref]) or public https:// manifest URL");
  }

  if (/^https?:\/\//i.test(raw)) {
    assertCleanRawUrlPath(raw);
    const url = isPublicHttpsUrl(raw, opts);
    if (!url) throw new Error(`Unsupported or non-public URL "${raw}" (public https:// without credentials required)`);
    if (url.hostname.toLowerCase() === "github.com") {
      const rawSegs = url.pathname.split("/").filter(Boolean);
      if (rawSegs.length < 2) throw new Error(`GitHub URL "${raw}" must include owner/repo`);
      const owner = rawSegs[0]!;
      const repo = rawSegs.length === 2 ? rawSegs[1]!.replace(/\.git$/i, "") : rawSegs[1]!;
      if (rawSegs.length === 2) {
        return buildGithubSource(owner, repo, "HEAD", null);
      }
      const mode = rawSegs[2];
      if (mode === "commit") {
        if (rawSegs.length !== 4) throw new Error(`GitHub commit URL "${raw}" must be /owner/repo/commit/<sha>`);
        return buildGithubSource(owner, repo, rawSegs[3]!, null);
      }
      if (mode === "tree" || mode === "blob") {
        let tail = rawSegs.slice(3);
        if (mode === "blob") {
          if (tail.length < 2 || tail[tail.length - 1] !== "archway-app.json") {
            throw new Error(`GitHub blob URL "${raw}" must point to archway-app.json`);
          }
          tail = tail.slice(0, -1);
        }
        if (tail.length === 0) throw new Error(`GitHub URL "${raw}" is missing a branch, tag, or commit ref`);
        if (tail.length === 1) {
          return buildGithubSource(owner, repo, tail[0]!, null);
        }
        if (SIMPLE_REF_HINT.test(tail[0]!)) {
          return buildGithubSource(owner, repo, tail[0]!, tail.slice(1).join("/"), tail);
        }
        return buildGithubSource(owner, repo, tail.join("/"), null, tail);
      }
      throw new Error(`Unsupported GitHub URL path "${raw}": expected /owner/repo, /tree/<ref>[/<subpath>], or /blob/<ref>/.../archway-app.json`);
    }
    return {
      kind: "url",
      manifestUrl: url.href,
      origin: url.origin,
      canonicalSpec: url.href,
      resolveAssetUrl: (assetRef: string) => {
        const clean = assertSafeRelativePath(assetRef);
        const resolved = new URL(clean, url.href);
        if (resolved.origin !== url.origin) {
          throw new Error(`Relative asset "${assetRef}" escaped manifest origin ${url.origin}`);
        }
        return resolved.href;
      },
    };
  }

  const stripped = raw.replace(/^github:/i, "");
  const atIdx = stripped.indexOf("@");
  if (atIdx >= 0 && stripped.indexOf("@", atIdx + 1) >= 0) {
    throw new Error(`Invalid GitHub shorthand "${raw}": multiple @ ref separators`);
  }
  const repoPart = atIdx >= 0 ? stripped.slice(0, atIdx) : stripped;
  const ref = atIdx >= 0 ? stripped.slice(atIdx + 1) : "HEAD";
  const parts = repoPart.split("/");
  if (parts.length < 2 || parts.some((p) => !p)) {
    throw new Error(`Invalid GitHub shorthand "${raw}": expected owner/repo[/subpath][@ref]`);
  }
  const subpath = parts.length > 2 ? parts.slice(2).join("/") : null;
  return buildGithubSource(parts[0]!, parts[1]!, ref, subpath);
}

export function buildGithubSource(
  owner: string,
  repo: string,
  ref: string,
  subpath: string | null = null,
  treeTail?: readonly string[],
): ParsedGithubSource {
  if (!GITHUB_OWNER.test(owner)) throw new Error(`Invalid GitHub owner "${owner}"`);
  if (!GITHUB_REPO.test(repo) || repo === "." || repo === "..") throw new Error(`Invalid GitHub repo "${repo}"`);
  if (!ref || !GIT_REF.test(ref) || ref.includes("..") || ref.startsWith("/") || ref.endsWith("/")) {
    throw new Error(`Invalid git ref "${ref}"`);
  }
  const cleanSubpath = subpath ? assertSafeSubpath(subpath) : null;
  const repoFullName = `${owner}/${repo}`;
  const specTarget = cleanSubpath ? `${repoFullName}/${cleanSubpath}` : repoFullName;
  return {
    kind: "github",
    owner,
    repo,
    ref,
    subpath: cleanSubpath,
    repoFullName,
    canonicalSpec: `github:${specTarget}@${ref}`,
    resolveCommitUrl: `https://api.github.com/repos/${owner}/${repo}/commits/${encodeURIComponent(ref)}`,
    rawFileUrl: (pinnedSha: string, relPath: string) => {
      if (!COMMIT_SHA.test(pinnedSha)) {
        throw new Error(`pinnedSha must be a 40-char hex commit SHA, got "${pinnedSha}"`);
      }
      const clean = assertSafeRelativePath(relPath);
      const fullPath = cleanSubpath ? `${cleanSubpath}/${clean}` : clean;
      return `https://raw.githubusercontent.com/${owner}/${repo}/${pinnedSha.toLowerCase()}/${fullPath}`;
    },
    ...(treeTail ? { treeTail } : {}),
  };
}

/** Candidate (ref, subpath) splits for multi-segment GitHub /tree/ URLs when branch names contain slashes. */
export function githubSourceCandidates(parsed: ParsedGithubSource): ParsedGithubSource[] {
  const out: ParsedGithubSource[] = [parsed];
  if (!parsed.treeTail || parsed.treeTail.length < 2) return out;
  const seen = new Set<string>([parsed.ref]);
  const maxRefDepth = Math.min(parsed.treeTail.length, 3);
  for (let k = 1; k <= maxRefDepth; k += 1) {
    const candRef = parsed.treeTail.slice(0, k).join("/");
    if (seen.has(candRef)) continue;
    const candSubpath = k < parsed.treeTail.length ? parsed.treeTail.slice(k).join("/") : null;
    try {
      out.push(buildGithubSource(parsed.owner, parsed.repo, candRef, candSubpath));
      seen.add(candRef);
    } catch {
      // Ignore invalid split combinations.
    }
  }
  return out;
}

/** Preserves monorepo subpath when updating a stored GitHub source spec to a new ref during upgrade. */
export function withAppSourceRef(
  sourceSpec: string | null | undefined,
  sourceRepo: string | null | undefined,
  sourceRef: string | null | undefined,
  requestedRef: string | null | undefined,
  opts: { allowInsecure?: boolean } = {},
): string | undefined {
  if (sourceSpec) {
    const parsed = parseAppSource(sourceSpec, opts);
    if (parsed.kind === "github") {
      return buildGithubSource(parsed.owner, parsed.repo, requestedRef ?? parsed.ref, parsed.subpath).canonicalSpec;
    }
    return parsed.canonicalSpec;
  }
  if (sourceRepo) {
    const [owner, repo] = sourceRepo.split("/");
    if (owner && repo) {
      return buildGithubSource(owner, repo, requestedRef ?? sourceRef ?? "HEAD", null).canonicalSpec;
    }
  }
  return undefined;
}

export type ValidationResult =
  | { ok: true; manifest: ArchwayAppManifest; warnings: string[] }
  | { ok: false; errors: string[] };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNonEmptyStr = (v: unknown, max = 255): v is string =>
  typeof v === "string" && v.trim().length > 0 && v.trim().length <= max;

export function validateAppManifest(
  raw: unknown,
  opts: { allowInsecure?: boolean; allowReservedSlug?: boolean } = {},
): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!isObj(raw)) return { ok: false, errors: ["Manifest root must be a JSON object"] };
  if (raw.schema !== APP_MANIFEST_SCHEMA) errors.push(`schema must be "${APP_MANIFEST_SCHEMA}"`);

  const slug = typeof raw.slug === "string" ? raw.slug.trim() : "";
  if (!SLUG_RE.test(slug)) {
    errors.push(`slug "${slug}" must match ^[a-z][a-z0-9_-]{1,63}$`);
  } else if (!opts.allowReservedSlug && RESERVED_SLUGS.has(slug)) {
    errors.push(`slug "${slug}" is reserved for a first-party Archway Estate app`);
  }

  if (!isNonEmptyStr(raw.name, 80)) errors.push("name is required (1-80 characters)");
  if (typeof raw.version !== "string" || !SEMVER_RE.test(raw.version.trim())) {
    errors.push("version must be valid semver (e.g. 1.0.0)");
  }
  if (!isNonEmptyStr(raw.description, 500)) errors.push("description is required (1-500 characters)");

  if (!isObj(raw.developer) || !isNonEmptyStr(raw.developer.name, 120)) {
    errors.push("developer.name is required");
  } else if (raw.developer.url !== undefined && (typeof raw.developer.url !== "string" || !isPublicHttpsUrl(raw.developer.url, opts))) {
    errors.push("developer.url must be a public https:// URL");
  }

  if (raw.homepage !== undefined && (typeof raw.homepage !== "string" || !isPublicHttpsUrl(raw.homepage, opts))) {
    errors.push("homepage must be a public https:// URL");
  }
  if (raw.icon !== undefined) {
    if (typeof raw.icon !== "string") errors.push("icon must be a relative path or https:// URL");
    else if (/^https?:\/\//i.test(raw.icon)) {
      if (!isPublicHttpsUrl(raw.icon, opts)) errors.push("icon URL must be public https://");
    } else {
      try { assertSafeRelativePath(raw.icon); } catch (e) { errors.push((e as Error).message); }
    }
  }

  let hasConsole = false;
  if (raw.console !== undefined) {
    hasConsole = true;
    const c = raw.console;
    if (!isObj(c)) {
      errors.push("console must be an object");
    } else {
      if (!CONSOLE_GROUPS.includes(c.group as ConsoleGroup)) {
        errors.push(`console.group must be one of ${CONSOLE_GROUPS.join(", ")}`);
      }
      if (!STORE_SCOPES.includes(c.storeScope as StoreScope)) {
        errors.push(`console.storeScope must be "required" or "optional"`);
      }
      if (typeof c.studioUrl !== "string" || !isPublicHttpsUrl(c.studioUrl, opts)) {
        errors.push("console.studioUrl must be a public https:// URL");
      }
      if (!Array.isArray(c.redirectUris) || c.redirectUris.length === 0 || c.redirectUris.length > 10) {
        errors.push("console.redirectUris must contain 1-10 public https:// callback URLs");
      } else {
        for (const u of c.redirectUris) {
          if (typeof u !== "string" || !isPublicHttpsUrl(u, opts)) {
            errors.push(`console.redirectUris contains invalid URL: ${String(u)}`);
          }
        }
      }
      if (!Array.isArray(c.allowedRoles) || c.allowedRoles.length === 0) {
        errors.push("console.allowedRoles must list at least one Console role");
      } else {
        for (const role of c.allowedRoles) {
          if (!CONSOLE_ROLES.includes(role as ConsoleRole)) {
            errors.push(`console.allowedRoles contains unknown role "${String(role)}"`);
          }
        }
      }
      if (c.deepLinks !== undefined) {
        if (!isObj(c.deepLinks)) errors.push("console.deepLinks must be an object");
        else {
          for (const [k, v] of Object.entries(c.deepLinks)) {
            if (typeof v !== "string" || !v.startsWith("/") || v.startsWith("//")) {
              errors.push(`console.deepLinks.${k} must be a root-relative path starting with /`);
            }
          }
        }
      }
    }
  }

  const extRaw = raw.extends;
  if (extRaw !== undefined && !isObj(extRaw)) {
    errors.push("extends must be an object keyed by Estate host slug");
  }
  const ext = isObj(extRaw) ? extRaw : {};
  const extKeys = Object.keys(ext);

  if (!hasConsole && extKeys.length === 0) {
    errors.push("Manifest must declare either `console` or at least one host under `extends`");
  }

  for (const key of extKeys) {
    if (!ESTATE_HOSTS.includes(key as EstateHost)) {
      errors.push(`extends.${key} is not a known Archway Estate host (${ESTATE_HOSTS.join(", ")})`);
      continue;
    }
    const spec = ext[key];
    if (!isObj(spec)) {
      errors.push(`extends.${key} must be an object`);
      continue;
    }
    if (typeof spec.required !== "boolean") {
      errors.push(`extends.${key}.required must be a boolean`);
    }
    if (key === "commerce") validateCommerceExtension(spec, errors, warnings, opts);
    else if (key === "agent") validateAgentExtension(spec, errors, opts);
    else validateGenericHostExtension(key, spec, errors);
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    manifest: {
      ...(raw as ArchwayAppManifest),
      slug,
      name: (raw.name as string).trim(),
      version: (raw.version as string).trim(),
      description: (raw.description as string).trim(),
      extends: ext as ArchwayAppManifest["extends"],
    },
    warnings,
  };
}

function validateCommerceExtension(
  spec: Record<string, unknown>,
  errors: string[],
  warnings: string[],
  opts: { allowInsecure?: boolean },
): void {
  let hasOAuthAppUrl = false;
  if (spec.oauth !== undefined) {
    if (!isObj(spec.oauth)) {
      errors.push("extends.commerce.oauth must be an object");
    } else {
      if (typeof spec.oauth.appUrl !== "string" || !isPublicHttpsUrl(spec.oauth.appUrl, opts)) {
        errors.push("extends.commerce.oauth.appUrl must be a public https:// URL");
      } else {
        hasOAuthAppUrl = true;
      }
      if (!Array.isArray(spec.oauth.redirectUrls) || spec.oauth.redirectUrls.length === 0 || spec.oauth.redirectUrls.length > 10) {
        errors.push("extends.commerce.oauth.redirectUrls must contain 1-10 URLs");
      } else {
        for (const u of spec.oauth.redirectUrls) {
          if (typeof u !== "string" || !isPublicHttpsUrl(u, opts)) {
            errors.push(`extends.commerce.oauth.redirectUrls invalid URL: ${String(u)}`);
          }
        }
      }
      if (!Array.isArray(spec.oauth.scopes)) {
        errors.push("extends.commerce.oauth.scopes must be an array of scope handles");
      } else {
        for (const s of spec.oauth.scopes) {
          if (typeof s !== "string" || !isScopeHandle(s)) {
            errors.push(`extends.commerce.oauth.scopes unknown or unsupported scope handle: ${String(s)}`);
          }
        }
        if (spec.oauth.scopes.includes("read_customers") || spec.oauth.scopes.includes("write_customers")) {
          warnings.push("Requests customer PII (read_customers) - review data access before approving.");
        }
      }
      if (spec.oauth.complianceUrls !== undefined) {
        if (!isObj(spec.oauth.complianceUrls)) {
          errors.push("extends.commerce.oauth.complianceUrls must be an object");
        } else {
          for (const field of ["customersDataRequest", "customersRedact", "shopRedact"] as const) {
            const val = spec.oauth.complianceUrls[field];
            if (val !== undefined && (typeof val !== "string" || !isPublicHttpsUrl(val, opts))) {
              errors.push(`extends.commerce.oauth.complianceUrls.${field} must be a public https:// URL`);
            }
          }
        }
      }
    }
  }

  if (spec.webhooks !== undefined) {
    if (!Array.isArray(spec.webhooks) || spec.webhooks.length > 25) {
      errors.push("extends.commerce.webhooks must be an array of at most 25 entries");
    } else {
      if (spec.webhooks.length > 0 && !hasOAuthAppUrl) {
        errors.push("extends.commerce.webhooks requires extends.commerce.oauth.appUrl");
      }
      const seen = new Set<string>();
      for (const [i, w] of spec.webhooks.entries()) {
        if (!isObj(w) || typeof w.topic !== "string" || !CATALOGUE_TOPICS.has(w.topic)) {
          errors.push(`extends.commerce.webhooks[${i}].topic is not a known Archway event topic`);
        } else if (seen.has(w.topic)) {
          errors.push(`extends.commerce.webhooks[${i}] duplicates topic "${w.topic}"`);
        } else {
          seen.add(w.topic);
        }
        if (!isObj(w) || typeof w.path !== "string" || !WEBHOOK_PATH_RE.test(w.path)) {
          errors.push(`extends.commerce.webhooks[${i}].path must be a clean root-relative path starting with /`);
        }
      }
    }
  }

  if (spec.functions !== undefined) {
    if (!Array.isArray(spec.functions) || spec.functions.length > 10) {
      errors.push("extends.commerce.functions must be an array of at most 10 functions");
    } else {
      const seenHandles = new Set<string>();
      for (const [i, f] of spec.functions.entries()) {
        if (!isObj(f)) {
          errors.push(`extends.commerce.functions[${i}] must be an object`);
          continue;
        }
        if (typeof f.handle !== "string" || !HANDLE_RE.test(f.handle) || f.handle.length > 64) {
          errors.push(`extends.commerce.functions[${i}].handle must be a valid slug`);
        } else if (seenHandles.has(f.handle)) {
          errors.push(`extends.commerce.functions[${i}] duplicates handle "${f.handle}"`);
        } else {
          seenHandles.add(f.handle);
        }
        if (!isNonEmptyStr(f.title, 100)) errors.push(`extends.commerce.functions[${i}].title is required`);
        try {
          functionMetadata(f);
        } catch (e) {
          errors.push(`extends.commerce.functions[${i}].${(e as Error).message}`);
        }
        if (f.target === CART_TRANSFORM_TARGET) {
          errors.push(`extends.commerce.functions[${i}].target cart.transform.run requires a standalone deployment. Install the app with write_cart_transforms, deploy at POST /admin/v1/orgs/:orgId/functions with appId, then call cartTransformCreate.`);
        } else if (!COMMERCE_FUNCTION_TARGETS.some(target => target === f.target)) {
          errors.push(`extends.commerce.functions[${i}].target must be a supported Commerce function target`);
        }
        if (f.discountClasses !== undefined) {
          if (!Array.isArray(f.discountClasses) || f.discountClasses.some((c) => !DISCOUNT_CLASSES.includes(c as (typeof DISCOUNT_CLASSES)[number]))) {
            errors.push(`extends.commerce.functions[${i}].discountClasses must contain PRODUCT, ORDER, or SHIPPING`);
          }
        }
        if (typeof f.wasm !== "string") errors.push(`extends.commerce.functions[${i}].wasm path required`);
        else {
          try { assertSafeRelativePath(f.wasm); } catch (e) { errors.push((e as Error).message); }
        }
        if (typeof f.sha256 !== "string" || !SHA256_RE.test(f.sha256)) {
          errors.push(`extends.commerce.functions[${i}].sha256 must be a 64-hex SHA-256 digest`);
        }
        if (typeof f.inputQuery !== "string") errors.push(`extends.commerce.functions[${i}].inputQuery path required`);
        else {
          try { assertSafeRelativePath(f.inputQuery); } catch (e) { errors.push((e as Error).message); }
        }
      }
    }
  }

  if (spec.checkoutBlocks !== undefined) {
    if (!Array.isArray(spec.checkoutBlocks) || spec.checkoutBlocks.length > 10) {
      errors.push("extends.commerce.checkoutBlocks must be an array of at most 10 relative JSON paths");
    } else {
      for (const [i, p] of spec.checkoutBlocks.entries()) {
        if (typeof p !== "string") errors.push(`extends.commerce.checkoutBlocks[${i}] must be a relative path`);
        else {
          try { assertSafeRelativePath(p); } catch (e) { errors.push((e as Error).message); }
        }
      }
    }
  }

  if (spec.pixels !== undefined) {
    if (!Array.isArray(spec.pixels) || spec.pixels.length > 5) {
      errors.push("extends.commerce.pixels must be an array of at most 5 entries");
    } else {
      const seenHandles = new Set<string>();
      for (const [i, px] of spec.pixels.entries()) {
        if (!isObj(px)) {
          errors.push(`extends.commerce.pixels[${i}] must be an object`);
          continue;
        }
        if (typeof px.handle !== "string" || !HANDLE_RE.test(px.handle) || px.handle.length > 64) {
          errors.push(`extends.commerce.pixels[${i}].handle must be a valid slug`);
        } else if (seenHandles.has(px.handle)) {
          errors.push(`extends.commerce.pixels[${i}] duplicates handle "${px.handle}"`);
        } else {
          seenHandles.add(px.handle);
        }
        if (!isNonEmptyStr(px.title, 100)) errors.push(`extends.commerce.pixels[${i}].title is required`);
        if (typeof px.source !== "string") errors.push(`extends.commerce.pixels[${i}].source path required`);
        else {
          try { assertSafeRelativePath(px.source); } catch (e) { errors.push((e as Error).message); }
        }
        if (typeof px.sha256 !== "string" || !SHA256_RE.test(px.sha256)) {
          errors.push(`extends.commerce.pixels[${i}].sha256 must be a 64-hex SHA-256 digest`);
        }
        if (px.allowedDomains !== undefined) {
          if (!Array.isArray(px.allowedDomains) || px.allowedDomains.some((d) => typeof d !== "string" || !d.trim())) {
            errors.push(`extends.commerce.pixels[${i}].allowedDomains must be an array of host strings`);
          }
        }
        if (px.cookieNames !== undefined) {
          if (!Array.isArray(px.cookieNames) || px.cookieNames.some((c) => typeof c !== "string" || !c.trim())) {
            errors.push(`extends.commerce.pixels[${i}].cookieNames must be an array of cookie name strings`);
          }
        }
      }
    }
  }

  if (spec.metafields !== undefined) {
    if (!Array.isArray(spec.metafields) || spec.metafields.length > 25) {
      errors.push("extends.commerce.metafields must be an array of at most 25 definitions");
    } else {
      const seen = new Set<string>();
      for (const [i, mf] of spec.metafields.entries()) {
        if (!isObj(mf)) {
          errors.push(`extends.commerce.metafields[${i}] must be an object`);
          continue;
        }
        if (typeof mf.ownerType !== "string" || !VALID_OWNER_TYPES.has(mf.ownerType)) {
          errors.push(`extends.commerce.metafields[${i}].ownerType must be a valid metafield ownerType`);
        }
        if (typeof mf.key !== "string" || !METAFIELD_KEY_RE.test(mf.key)) {
          errors.push(`extends.commerce.metafields[${i}].key must match ^[A-Za-z0-9_-]{2,64}$`);
        }
        if (!isNonEmptyStr(mf.name, 100)) {
          errors.push(`extends.commerce.metafields[${i}].name is required`);
        }
        if (typeof mf.type !== "string") {
          errors.push(`extends.commerce.metafields[${i}].type is required`);
        } else {
          try { parseType(mf.type); } catch { errors.push(`extends.commerce.metafields[${i}].type "${mf.type}" is not a supported metafield type`); }
        }
        const pair = `${String(mf.ownerType)}:${String(mf.key)}`;
        if (seen.has(pair)) errors.push(`extends.commerce.metafields[${i}] duplicates ${pair}`);
        else seen.add(pair);
      }
    }
  }
}

function validateAgentExtension(spec: Record<string, unknown>, errors: string[], opts: { allowInsecure?: boolean }): void {
  if (spec.mcpUrl !== undefined && (typeof spec.mcpUrl !== "string" || !isPublicHttpsUrl(spec.mcpUrl, opts))) {
    errors.push("extends.agent.mcpUrl must be a public https:// URL");
  }
  if (spec.skills !== undefined) {
    if (!Array.isArray(spec.skills) || spec.skills.length > 20) {
      errors.push("extends.agent.skills must be an array of at most 20 relative SKILL.md paths");
    } else {
      for (const s of spec.skills) {
        if (typeof s !== "string") errors.push("extends.agent.skills entries must be strings");
        else {
          try { assertSafeRelativePath(s); } catch (e) { errors.push((e as Error).message); }
        }
      }
    }
  }
}

function validateGenericHostExtension(host: string, spec: Record<string, unknown>, errors: string[]): void {
  if (spec.configFragments !== undefined) {
    if (!Array.isArray(spec.configFragments) || spec.configFragments.length > 20) {
      errors.push(`extends.${host}.configFragments must be an array of relative paths`);
    } else {
      for (const f of spec.configFragments) {
        if (typeof f !== "string") errors.push(`extends.${host}.configFragments entries must be strings`);
        else {
          try { assertSafeRelativePath(f); } catch (e) { errors.push((e as Error).message); }
        }
      }
    }
  }
}

function normalizeHostEntry(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
  return parsed ? parsed.host.toLowerCase() : trimmed.toLowerCase();
}

export function collectOutboundHosts(manifest: ArchwayAppManifest): string[] {
  const hosts = new Set<string>();
  const add = (u?: string) => {
    if (!u) return;
    const parsed = URL.parse(u);
    if (parsed) hosts.add(parsed.host.toLowerCase());
  };
  add(manifest.console?.studioUrl);
  for (const r of manifest.console?.redirectUris ?? []) add(r);
  add(manifest.extends.commerce?.oauth?.appUrl);
  for (const r of manifest.extends.commerce?.oauth?.redirectUrls ?? []) add(r);
  add(manifest.extends.commerce?.oauth?.complianceUrls?.customersDataRequest);
  add(manifest.extends.commerce?.oauth?.complianceUrls?.customersRedact);
  add(manifest.extends.commerce?.oauth?.complianceUrls?.shopRedact);
  for (const px of manifest.extends.commerce?.pixels ?? []) {
    for (const domain of px.allowedDomains ?? []) {
      const normalized = normalizeHostEntry(domain);
      if (normalized) hosts.add(normalized);
    }
  }
  add(manifest.extends.agent?.mcpUrl);
  return [...hosts].sort();
}

export type CommerceInstallPlan = {
  installable: boolean;
  slug: string;
  version: string;
  pinnedSha: string | null;
  piiAccess: boolean;
  outboundHosts: string[];
  resources: string[];
  skippedHosts: string[];
  blockers: string[];
};

export function planCommerceInstall(manifest: ArchwayAppManifest, pinnedSha: string | null): CommerceInstallPlan {
  const blockers: string[] = [];
  const resources: string[] = [];
  const skippedHosts: string[] = [];

  if (manifest.console) skippedHosts.push("console");
  for (const host of Object.keys(manifest.extends)) {
    if (host !== "commerce") skippedHosts.push(host);
  }

  const c = manifest.extends.commerce;
  if (!c) {
    blockers.push(`App "${manifest.slug}" does not declare a Commerce extension (extends.commerce). Install it in Archway Console instead.`);
  } else {
    if (c.oauth) resources.push(`oauth:${c.oauth.scopes.length}_scopes`);
    for (const wh of c.webhooks ?? []) resources.push(`webhook:${wh.topic}`);
    for (const fn of c.functions ?? []) resources.push(`wasm_function:${fn.handle}(${fn.target})`);
    for (const blk of c.checkoutBlocks ?? []) resources.push(`checkout_block:${blk}`);
    for (const px of c.pixels ?? []) resources.push(`custom_pixel:${px.handle}`);
    for (const mf of c.metafields ?? []) resources.push(`metafield:${mf.ownerType}:${mf.key}`);
  }

  const scopes = c?.oauth?.scopes ?? [];
  const piiAccess = scopes.includes("read_customers") || scopes.includes("write_customers");

  return {
    installable: blockers.length === 0,
    slug: manifest.slug,
    version: manifest.version,
    pinnedSha,
    piiAccess,
    outboundHosts: collectOutboundHosts(manifest),
    resources,
    skippedHosts: skippedHosts.sort(),
    blockers,
  };
}

/** SHA-256 content digests for manifest-referenced artifacts that do not declare their own inline sha256. */
export type ResolvedArtifactDigests = {
  functionInputQueries: Record<string, string>;
  checkoutBlocks: Record<string, string>;
};

export const RESOLVED_DIGESTS_KEY = "_resolvedDigests" as const;

/** Key-order-independent JSON serializer used for deterministic configuration & artifact digesting. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Deterministic SHA-256 digest of all resolved artifact digests (checkout blocks + function input queries). */
export function artifactDigestsHash(digests: ResolvedArtifactDigests): string {
  return createHash("sha256").update(stableJson(digests), "utf8").digest("hex");
}

/** Extracts the clean ArchwayAppManifest and optional persisted ResolvedArtifactDigests from stored sourceManifest JSONB. */
export function extractStoredManifest(raw: Record<string, unknown>): {
  manifest: ArchwayAppManifest;
  digests?: ResolvedArtifactDigests;
} {
  const { [RESOLVED_DIGESTS_KEY]: rawDigests, ...rest } = raw;
  let digests: ResolvedArtifactDigests | undefined;
  if (
    isObj(rawDigests) &&
    isObj(rawDigests.functionInputQueries) &&
    isObj(rawDigests.checkoutBlocks)
  ) {
    const functionInputQueries: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawDigests.functionInputQueries)) {
      if (typeof v === "string") functionInputQueries[k] = v;
    }
    const checkoutBlocks: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawDigests.checkoutBlocks)) {
      if (typeof v === "string") checkoutBlocks[k] = v;
    }
    digests = { functionInputQueries, checkoutBlocks };
  }
  return { manifest: rest as unknown as ArchwayAppManifest, digests };
}

function normalizedDiscountClasses(classes?: readonly string[]): string {
  return [...new Set(classes ?? [])].sort().join(",");
}

function normalizedPixelDomains(domains?: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const d of domains ?? []) {
    const normalized = normalizeHostEntry(d);
    if (normalized) out.add(normalized);
  }
  return out;
}

function normalizedCookieNames(names?: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const c of names ?? []) {
    const trimmed = c.trim();
    if (trimmed) out.add(trimmed);
  }
  return out;
}

export type UpgradeDiff = {
  fromVersion: string;
  toVersion: string;
  fromSha: string | null;
  toSha: string | null;
  requiresReconsent: boolean;
  addedScopes: string[];
  removedScopes: string[];
  addedOutboundHosts: string[];
  addedWebhooks: string[];
  addedOrChangedWasm: string[];
  addedOrChangedPixels: string[];
  addedCheckoutBlocks: string[];
  addedMetafields: string[];
  addedHosts: string[];
};

export function diffUpgrade(
  current: { manifest: ArchwayAppManifest; pinnedSha: string | null; digests?: ResolvedArtifactDigests },
  candidate: { manifest: ArchwayAppManifest; pinnedSha: string | null; digests?: ResolvedArtifactDigests },
): UpgradeDiff {
  const oldC = current.manifest.extends.commerce;
  const newC = candidate.manifest.extends.commerce;

  const oldScopes = new Set(oldC?.oauth?.scopes ?? []);
  const newScopes = new Set(newC?.oauth?.scopes ?? []);
  const addedScopes = [...newScopes].filter((s) => !oldScopes.has(s)).sort();
  const removedScopes = [...oldScopes].filter((s) => !newScopes.has(s)).sort();

  const oldOutbound = new Set(collectOutboundHosts(current.manifest));
  const addedOutboundHosts = collectOutboundHosts(candidate.manifest).filter((h) => !oldOutbound.has(h));

  const oldWebhooks = new Set((oldC?.webhooks ?? []).map((w) => `${w.topic}:${w.path}`));
  const addedWebhooks = (newC?.webhooks ?? [])
    .filter((w) => !oldWebhooks.has(`${w.topic}:${w.path}`))
    .map((w) => w.topic)
    .sort();

  const oldFunctions = new Map((oldC?.functions ?? []).map((f) => [f.handle, f]));
  const addedOrChangedWasm = (newC?.functions ?? [])
    .filter((f) => {
      const prev = oldFunctions.get(f.handle);
      if (!prev) return true;
      if (prev.sha256.toLowerCase() !== f.sha256.toLowerCase()) return true;
      if (prev.inputQuery !== f.inputQuery) return true;
      if (prev.target !== f.target) return true;
      if ((prev.exportName?.trim() || "_start") !== (f.exportName?.trim() || "_start")) return true;
      if (normalizedDiscountClasses(prev.discountClasses) !== normalizedDiscountClasses(f.discountClasses)) return true;
      if (stableJson(prev.defaultConfiguration ?? null) !== stableJson(f.defaultConfiguration ?? null)) return true;
      if (candidate.digests) {
        const nextQueryDigest = candidate.digests.functionInputQueries[f.handle];
        if (nextQueryDigest !== undefined && current.digests?.functionInputQueries[f.handle] !== nextQueryDigest) {
          return true;
        }
      }
      return false;
    })
    .map((f) => f.handle)
    .sort();

  const oldPixels = new Map((oldC?.pixels ?? []).map((p) => [p.handle, p]));
  const addedOrChangedPixels = (newC?.pixels ?? [])
    .filter((p) => {
      const prev = oldPixels.get(p.handle);
      if (!prev) return true;
      if (prev.sha256.toLowerCase() !== p.sha256.toLowerCase()) return true;
      const prevDomains = normalizedPixelDomains(prev.allowedDomains);
      for (const domain of normalizedPixelDomains(p.allowedDomains)) {
        if (!prevDomains.has(domain)) return true;
      }
      const prevCookies = normalizedCookieNames(prev.cookieNames);
      for (const cookie of normalizedCookieNames(p.cookieNames)) {
        if (!prevCookies.has(cookie)) return true;
      }
      return false;
    })
    .map((p) => p.handle)
    .sort();

  const oldBlocks = new Set(oldC?.checkoutBlocks ?? []);
  const addedCheckoutBlocks = (newC?.checkoutBlocks ?? [])
    .filter((b) => {
      if (!oldBlocks.has(b)) return true;
      if (candidate.digests) {
        const nextBlockDigest = candidate.digests.checkoutBlocks[b];
        if (nextBlockDigest !== undefined && current.digests?.checkoutBlocks[b] !== nextBlockDigest) {
          return true;
        }
      }
      return false;
    })
    .sort();

  const oldMf = new Set((oldC?.metafields ?? []).map((m) => `${m.ownerType}:${m.key}`));
  const addedMetafields = (newC?.metafields ?? [])
    .filter((m) => !oldMf.has(`${m.ownerType}:${m.key}`))
    .map((m) => `${m.ownerType}:${m.key}`)
    .sort();

  const oldHosts = new Set([
    ...(current.manifest.console ? ["console"] : []),
    ...Object.keys(current.manifest.extends),
  ]);
  const addedHosts = [
    ...(candidate.manifest.console ? ["console"] : []),
    ...Object.keys(candidate.manifest.extends),
  ]
    .filter((h) => !oldHosts.has(h))
    .sort();

  const requiresReconsent =
    addedScopes.length > 0 ||
    addedOutboundHosts.length > 0 ||
    addedWebhooks.length > 0 ||
    addedOrChangedWasm.length > 0 ||
    addedOrChangedPixels.length > 0 ||
    addedCheckoutBlocks.length > 0 ||
    addedMetafields.length > 0 ||
    addedHosts.length > 0;

  return {
    fromVersion: current.manifest.version,
    toVersion: candidate.manifest.version,
    fromSha: current.pinnedSha,
    toSha: candidate.pinnedSha,
    requiresReconsent,
    addedScopes,
    removedScopes,
    addedOutboundHosts,
    addedWebhooks,
    addedOrChangedWasm,
    addedOrChangedPixels,
    addedCheckoutBlocks,
    addedMetafields,
    addedHosts,
  };
}

/** Deterministic SHA-256 digest of an UpgradeDiff used to bind owner re-consent to the exact reviewed escalation. */
export function upgradeDiffHash(diff: UpgradeDiff): string {
  return createHash("sha256").update(JSON.stringify(diff)).digest("hex");
}
