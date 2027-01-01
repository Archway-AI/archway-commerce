// SSRF-safe GitHub & direct HTTPS source resolver for `archway.app.v1`.
// Runs strictly outside any DB transaction: resolves GitHub refs to immutable 40-char commit SHAs,
// fetches `archway-app.json` + declared Commerce artifacts with strict byte caps and zero silent redirects,
// verifies SHA-256 integrity of every binary/script, and validates every Wasm module, checkout block, and pixel.
import { createHash } from "node:crypto";
import { WriteError } from "../admin/input.ts";
import { parseCheckoutBlocks, type CheckoutBlock } from "../checkout/blocks.ts";
import { EgressRefused, pinnedFetch, type Resolver } from "../events/egress.ts";
import { installFunctionInput, type InstallFunctionInput } from "../functions/admin-input.ts";
import { MAX_MODULE_BYTES, MAX_QUERY_BYTES } from "../functions/limits.ts";
import { parsePixelSpec, type PixelSpec } from "../pixels/custom.ts";
import {
  githubSourceCandidates,
  parseAppSource,
  validateAppManifest,
  type ArchwayAppManifest,
  type CommerceMetafieldSpec,
  type ParsedAppSource,
} from "./manifest.ts";

export const MAX_MANIFEST_BYTES = 64 * 1024;
export const MAX_COMMIT_JSON_BYTES = 64 * 1024;
export const MAX_CHECKOUT_BLOCK_BYTES = 32 * 1024;
export const MAX_PIXEL_BYTES = 64 * 1024;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

export class SourceFetchError extends Error {
  readonly status: 400 | 409 | 422 | 429 | 502;
  readonly code: string;
  constructor(status: 400 | 409 | 422 | 429 | 502, message: string, code = "SOURCE_ERROR") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function errorDetail(error: unknown): string {
  if (error instanceof WriteError && error.userErrors?.length) {
    return error.userErrors.map((entry) => entry.message).join("; ");
  }
  return error instanceof Error ? error.message : String(error);
}

function rateLimitResetIso(headers: Headers): string | null {
  const reset = headers.get("x-ratelimit-reset")?.trim();
  if (reset && /^\d+$/.test(reset)) {
    const epoch = Number(reset);
    if (Number.isFinite(epoch) && epoch > 0) return new Date(epoch * 1000).toISOString();
  }
  const retryAfter = headers.get("retry-after")?.trim();
  if (retryAfter && /^\d+$/.test(retryAfter)) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) return new Date(Date.now() + seconds * 1000).toISOString();
  }
  return null;
}

export type ResolvedPixelArtifact = {
  handle: string;
  spec: PixelSpec;
  sha256: string;
};

export type ResolvedAppSource = {
  sourceKind: "github" | "url";
  sourceSpec: string;
  sourceRepo: string | null;
  sourceRef: string | null;
  pinnedSha: string | null;
  manifestSha256: string;
  manifest: ArchwayAppManifest;
  warnings: string[];
  artifacts: {
    functions: InstallFunctionInput[];
    checkoutBlocks: CheckoutBlock[];
    pixels: ResolvedPixelArtifact[];
    metafields: CommerceMetafieldSpec[];
  };
};

export type ResolveAppSourceOptions = {
  allowInsecure?: boolean;
  fetchImpl?: typeof fetch;
  resolve?: Resolver;
  timeoutMs?: number;
};

async function fetchBoundedBytes(
  url: string,
  maxBytes: number,
  opts: ResolveAppSourceOptions,
  headers: Record<string, string> = {},
): Promise<Buffer> {
  const transport =
    opts.fetchImpl ??
    pinnedFetch({
      allowInsecure: opts.allowInsecure ?? false,
      resolve: opts.resolve,
      timeoutMs: opts.timeoutMs ?? 10_000,
      maxResponseBytes: maxBytes,
    });

  let response: Response;
  try {
    response = await transport(url, {
      method: "GET",
      redirect: "manual",
      headers: {
        "user-agent": "archway-commerce-apps/1.0",
        ...headers,
      },
    });
  } catch (error) {
    if (error instanceof EgressRefused) {
      throw new SourceFetchError(400, `Source URL refused: ${error.message}`, "SOURCE_REFUSED");
    }
    const msg = error instanceof Error ? error.message : String(error);
    if (/too large/i.test(msg)) {
      throw new SourceFetchError(422, `Artifact at ${url} exceeded size cap (${maxBytes} bytes)`, "ARTIFACT_TOO_LARGE");
    }
    throw new SourceFetchError(502, `Failed to fetch ${url}: ${msg}`, "SOURCE_FETCH_FAILED");
  }

  if (response.status >= 300 && response.status < 400) {
    throw new SourceFetchError(422, `Unexpected redirect (${response.status}) fetching ${url}`, "SOURCE_REDIRECT_BLOCKED");
  }
  if (!response.ok) {
    const isRateLimited = response.status === 429 || (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0");
    if (isRateLimited) {
      const resetIso = rateLimitResetIso(response.headers);
      const resetDetail = resetIso ? ` (resets at ${resetIso})` : "";
      throw new SourceFetchError(
        429,
        `GitHub API rate limit exceeded${resetDetail}. Pin a 40-char commit SHA (owner/repo@<sha>) to bypass GitHub commit lookup.`,
        "GITHUB_RATE_LIMITED",
      );
    }
    throw new SourceFetchError(
      response.status === 404 ? 422 : 502,
      `Source returned HTTP ${response.status} for ${url}`,
      response.status === 404 ? "SOURCE_NOT_FOUND" : "SOURCE_HTTP_ERROR",
    );
  }

  const buf = Buffer.from(await response.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new SourceFetchError(422, `Artifact at ${url} exceeded size cap (${maxBytes} bytes)`, "ARTIFACT_TOO_LARGE");
  }
  return buf;
}

function sha256Hex(bytes: Buffer | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function assetUrlOf(parsed: ParsedAppSource, pinnedSha: string | null, relPath: string): string {
  if (parsed.kind === "github") {
    if (!pinnedSha) throw new SourceFetchError(502, "Missing resolved commit SHA for GitHub source");
    return parsed.rawFileUrl(pinnedSha, relPath);
  }
  return parsed.resolveAssetUrl(relPath);
}

export async function resolveAppSource(sourceInput: string, opts: ResolveAppSourceOptions = {}): Promise<ResolvedAppSource> {
  let parsed: ParsedAppSource;
  try {
    parsed = parseAppSource(sourceInput, { allowInsecure: opts.allowInsecure });
  } catch (error) {
    throw new SourceFetchError(400, (error as Error).message, "INVALID_SOURCE");
  }

  let activeSource: ParsedAppSource = parsed;
  let pinnedSha: string | null = null;
  let manifestUrl: string;

  if (parsed.kind === "github") {
    const candidates = githubSourceCandidates(parsed);
    let lastError: unknown;
    for (let i = 0; i < candidates.length; i += 1) {
      const cand = candidates[i]!;
      if (COMMIT_SHA_RE.test(cand.ref)) {
        pinnedSha = cand.ref.toLowerCase();
        activeSource = cand;
        break;
      }
      try {
        const commitBuf = await fetchBoundedBytes(cand.resolveCommitUrl, MAX_COMMIT_JSON_BYTES, opts, {
          accept: "application/vnd.github.sha",
        });
        const rawText = commitBuf.toString("utf8").trim();
        let sha = "";
        if (COMMIT_SHA_RE.test(rawText)) {
          sha = rawText;
        } else {
          let commitJson: unknown;
          try {
            commitJson = JSON.parse(rawText);
          } catch {
            throw new SourceFetchError(502, "GitHub commit lookup returned invalid response", "SOURCE_INVALID_JSON");
          }
          sha = typeof (commitJson as { sha?: unknown })?.sha === "string" ? (commitJson as { sha: string }).sha.trim() : "";
        }
        if (!COMMIT_SHA_RE.test(sha)) {
          throw new SourceFetchError(502, "GitHub commit lookup did not return a valid 40-char commit SHA", "SOURCE_INVALID_SHA");
        }
        pinnedSha = sha.toLowerCase();
        activeSource = cand;
        break;
      } catch (error) {
        lastError = error;
        const isNotFound = error instanceof SourceFetchError && error.code === "SOURCE_NOT_FOUND";
        if (!isNotFound) throw error;
        if (i === candidates.length - 1) {
          throw new SourceFetchError(
            422,
            `GitHub repository "${parsed.repoFullName}" or ref "${parsed.ref}" not found (repository may be private, missing, or the ref does not exist).`,
            "SOURCE_NOT_FOUND",
          );
        }
      }
    }
    if (!pinnedSha || activeSource.kind !== "github") {
      throw lastError ?? new SourceFetchError(422, "Could not resolve GitHub commit SHA", "SOURCE_NOT_FOUND");
    }
    manifestUrl = activeSource.rawFileUrl(pinnedSha, "archway-app.json");
  } else {
    manifestUrl = parsed.manifestUrl;
  }

  let manifestBuf: Buffer;
  try {
    manifestBuf = await fetchBoundedBytes(manifestUrl, MAX_MANIFEST_BYTES, opts, { accept: "application/json" });
  } catch (error) {
    if (error instanceof SourceFetchError && error.code === "SOURCE_NOT_FOUND") {
      const location = activeSource.kind === "github"
        ? activeSource.subpath
          ? `${activeSource.subpath}/archway-app.json`
          : "archway-app.json"
        : manifestUrl;
      throw new SourceFetchError(
        422,
        `archway-app.json not found at ${location}${activeSource.kind === "github" ? ` in ${activeSource.repoFullName}@${pinnedSha}` : ""}.`,
        "MANIFEST_NOT_FOUND",
      );
    }
    throw error;
  }
  const manifestSha256 = sha256Hex(manifestBuf);

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(manifestBuf.toString("utf8"));
  } catch {
    throw new SourceFetchError(422, "archway-app.json is not valid JSON", "MANIFEST_INVALID_JSON");
  }

  const checked = validateAppManifest(rawManifest, { allowInsecure: opts.allowInsecure });
  if (!checked.ok) {
    throw new SourceFetchError(422, `Invalid archway-app.json: ${checked.errors.join("; ")}`, "MANIFEST_INVALID");
  }
  const { manifest, warnings } = checked;

  const functions: InstallFunctionInput[] = [];
  const checkoutBlocks: CheckoutBlock[] = [];
  const pixels: ResolvedPixelArtifact[] = [];
  const commerce = manifest.extends.commerce;

  if (commerce) {
    for (const fnSpec of commerce.functions ?? []) {
      const wasmUrl = assetUrlOf(activeSource, pinnedSha, fnSpec.wasm);
      const queryUrl = assetUrlOf(activeSource, pinnedSha, fnSpec.inputQuery);
      const [wasmBuf, queryBuf] = await Promise.all([
        fetchBoundedBytes(wasmUrl, MAX_MODULE_BYTES, opts),
        fetchBoundedBytes(queryUrl, MAX_QUERY_BYTES, opts),
      ]);
      const actualSha = sha256Hex(wasmBuf);
      if (actualSha !== fnSpec.sha256.toLowerCase()) {
        throw new SourceFetchError(
          422,
          `Function "${fnSpec.handle}" Wasm SHA-256 mismatch: expected ${fnSpec.sha256.toLowerCase()}, got ${actualSha}`,
          "ARTIFACT_SHA256_MISMATCH",
        );
      }
      try {
        const validated = installFunctionInput({
          handle: fnSpec.handle,
          title: fnSpec.title,
          description: fnSpec.description,
          ui: fnSpec.ui,
          target: fnSpec.target,
          ...(fnSpec.exportName ? { exportName: fnSpec.exportName } : {}),
          ...(fnSpec.discountClasses ? { discountClasses: fnSpec.discountClasses } : {}),
          ...(fnSpec.defaultConfiguration !== undefined ? { configuration: fnSpec.defaultConfiguration } : {}),
          inputQuery: queryBuf.toString("utf8"),
          wasmBase64: wasmBuf.toString("base64"),
          wasmSha256: actualSha,
        }, { allowDeferredAppId: true });
        functions.push(validated);
      } catch (error) {
        throw new SourceFetchError(
          422,
          `Function "${fnSpec.handle}" failed validation: ${errorDetail(error)}`,
          "FUNCTION_INVALID",
        );
      }
    }

    for (const blockPath of commerce.checkoutBlocks ?? []) {
      const blockUrl = assetUrlOf(activeSource, pinnedSha, blockPath);
      const blockBuf = await fetchBoundedBytes(blockUrl, MAX_CHECKOUT_BLOCK_BYTES, opts, { accept: "application/json" });
      let rawBlock: unknown;
      try {
        rawBlock = JSON.parse(blockBuf.toString("utf8"));
      } catch {
        throw new SourceFetchError(422, `Checkout block "${blockPath}" is not valid JSON`, "CHECKOUT_BLOCK_INVALID");
      }
      try {
        const [parsedBlock] = parseCheckoutBlocks([rawBlock]);
        if (parsedBlock) checkoutBlocks.push(parsedBlock);
      } catch (error) {
        throw new SourceFetchError(
          422,
          `Checkout block "${blockPath}" failed validation: ${errorDetail(error)}`,
          "CHECKOUT_BLOCK_INVALID",
        );
      }
    }

    for (const pxSpec of commerce.pixels ?? []) {
      const pixelUrl = assetUrlOf(activeSource, pinnedSha, pxSpec.source);
      const pixelBuf = await fetchBoundedBytes(pixelUrl, MAX_PIXEL_BYTES, opts);
      const actualSha = sha256Hex(pixelBuf);
      if (actualSha !== pxSpec.sha256.toLowerCase()) {
        throw new SourceFetchError(
          422,
          `Pixel "${pxSpec.handle}" SHA-256 mismatch: expected ${pxSpec.sha256.toLowerCase()}, got ${actualSha}`,
          "ARTIFACT_SHA256_MISMATCH",
        );
      }
      try {
        const spec = parsePixelSpec({
          name: pxSpec.title,
          kind: "custom",
          code: pixelBuf.toString("utf8"),
          ...(pxSpec.allowedDomains ? { allowedDomains: pxSpec.allowedDomains } : {}),
          ...(pxSpec.cookieNames ? { cookieNames: pxSpec.cookieNames } : {}),
        });
        pixels.push({ handle: pxSpec.handle, spec, sha256: actualSha });
      } catch (error) {
        throw new SourceFetchError(
          422,
          `Pixel "${pxSpec.handle}" failed validation: ${errorDetail(error)}`,
          "PIXEL_INVALID",
        );
      }
    }
  }

  return {
    sourceKind: activeSource.kind,
    sourceSpec: activeSource.canonicalSpec,
    sourceRepo: activeSource.kind === "github" ? activeSource.repoFullName : null,
    sourceRef: activeSource.kind === "github" ? activeSource.ref : null,
    pinnedSha,
    manifestSha256,
    manifest,
    warnings,
    artifacts: {
      functions,
      checkoutBlocks,
      pixels,
      metafields: commerce?.metafields ?? [],
    },
  };
}
