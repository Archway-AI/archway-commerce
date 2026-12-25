// Continuous read-only Shopify -> Archway Commerce live shadow mirror CLI.
//
// Reads credentials exclusively from environment variables (never prints tokens):
//   SHOPIFY_SHOP_DOMAIN    - e.g. northwind-goods.myshopify.com
//   SHOPIFY_ADMIN_TOKEN    - read-only Shopify Admin API access token
//   COMMERCE_API_URL       - e.g. http://127.0.0.1:4732
//   COMMERCE_ORG_ID        - target Archway Commerce shop org ID
//   COMMERCE_ADMIN_TOKEN   - Archway Commerce admin bearer token for that org
//
// Usage:
//   node scripts/shopify-mirror.ts --once [--cursor-file ./mirror-cursors.json] [--dry-run]
//   node scripts/shopify-mirror.ts --interval-seconds 60 --cursor-file ./mirror-cursors.json
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { httpApi } from "../src/importer/api.ts";
import { shopifyAuth, shopifySource } from "../src/importer/shopify-api.ts";
import { MIRROR_RESOURCES, pollShopifyDelta } from "../src/importer/shopify-mirror.ts";
import type { MirrorResource, ShopifyDeltaPollResult, ShopifyMirrorCursorState } from "../src/importer/shopify-mirror.ts";

export type MirrorCliConfig = {
  once: boolean;
  intervalSeconds: number | null;
  cursorFile: string | null;
  dryRun: boolean;
  overlapSeconds: number;
  resources: MirrorResource[];
  by: string;
};

export function parseMirrorCliArgs(argv: readonly string[]): MirrorCliConfig {
  const { values } = parseArgs({
    args: [...argv],
    allowPositionals: false,
    options: {
      once: { type: "boolean", default: false },
      "interval-seconds": { type: "string" },
      "cursor-file": { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "overlap-seconds": { type: "string", default: "60" },
      resources: { type: "string" },
      by: { type: "string", default: "shopify-live-mirror" },
    },
  });

  let intervalSeconds: number | null = null;
  if (values["interval-seconds"] !== undefined) {
    const parsed = Number(values["interval-seconds"]);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error("--interval-seconds must be a positive number");
    }
    intervalSeconds = parsed;
  }

  if (values.once && intervalSeconds !== null) {
    throw new Error("Specify either --once or --interval-seconds, not both");
  }

  const overlapSeconds = Number(values["overlap-seconds"]);
  if (!Number.isFinite(overlapSeconds) || overlapSeconds < 0) {
    throw new Error("--overlap-seconds must be a non-negative number");
  }

  let resources: MirrorResource[] = [...MIRROR_RESOURCES];
  if (values.resources !== undefined) {
    const requested = values.resources.split(",").map((s) => s.trim()).filter(Boolean);
    if (!requested.length || !requested.every((r): r is MirrorResource => MIRROR_RESOURCES.includes(r as MirrorResource))) {
      throw new Error(`--resources must be a comma-separated subset of: ${MIRROR_RESOURCES.join(",")}`);
    }
    resources = [...new Set(requested)];
  }

  return {
    once: values.once || intervalSeconds === null,
    intervalSeconds,
    cursorFile: values["cursor-file"]?.trim() || null,
    dryRun: values["dry-run"],
    overlapSeconds,
    resources,
    by: values.by.trim() || "shopify-live-mirror",
  };
}

export function loadCursorFile(filePath: string): ShopifyMirrorCursorState {
  const empty: ShopifyMirrorCursorState = { products: null, customers: null, orders: null };
  if (!existsSync(filePath)) return empty;
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Cursor file ${filePath} must contain a JSON object`);
  }
  return {
    products: typeof parsed.products === "string" ? parsed.products : null,
    customers: typeof parsed.customers === "string" ? parsed.customers : null,
    orders: typeof parsed.orders === "string" ? parsed.orders : null,
  };
}

export function saveCursorFile(filePath: string, cursors: ShopifyMirrorCursorState): void {
  const dir = dirname(filePath);
  if (dir && dir !== ".") mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(cursors, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(tempPath, filePath);
}

export function sanitizeCliError(error: unknown, secrets: readonly (string | undefined)[]): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      message = message.replaceAll(secret, "[REDACTED]");
    }
  }
  return message;
}

export type MirrorCliEnv = {
  SHOPIFY_SHOP_DOMAIN?: string;
  SHOPIFY_ADMIN_TOKEN?: string;
  COMMERCE_API_URL?: string;
  COMMERCE_ORG_ID?: string;
  COMMERCE_ADMIN_TOKEN?: string;
};

export type RunMirrorCliDeps = {
  poll?: typeof pollShopifyDelta;
  writeLine?: (line: string) => void;
  writeError?: (line: string) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
};

export async function runMirrorCli(
  argv: readonly string[],
  env: MirrorCliEnv,
  deps: RunMirrorCliDeps = {},
): Promise<{ exitCode: number; lastResult: ShopifyDeltaPollResult | null }> {
  const writeLine = deps.writeLine ?? ((line: string) => process.stdout.write(`${line}\n`));
  const writeError = deps.writeError ?? ((line: string) => process.stderr.write(`${line}\n`));
  const secrets = [env.SHOPIFY_ADMIN_TOKEN, env.COMMERCE_ADMIN_TOKEN];

  let config: MirrorCliConfig;
  try {
    config = parseMirrorCliArgs(argv);
  } catch (error) {
    writeError(sanitizeCliError(error, secrets));
    return { exitCode: 2, lastResult: null };
  }

  const shopDomain = env.SHOPIFY_SHOP_DOMAIN?.trim();
  const shopifyToken = env.SHOPIFY_ADMIN_TOKEN?.trim();
  const commerceApiUrl = env.COMMERCE_API_URL?.trim();
  const commerceOrgId = env.COMMERCE_ORG_ID?.trim();
  const commerceAdminToken = env.COMMERCE_ADMIN_TOKEN?.trim();

  const missing: string[] = [];
  if (!shopDomain) missing.push("SHOPIFY_SHOP_DOMAIN");
  if (!shopifyToken) missing.push("SHOPIFY_ADMIN_TOKEN");
  if (!commerceApiUrl) missing.push("COMMERCE_API_URL");
  if (!commerceOrgId) missing.push("COMMERCE_ORG_ID");
  if (!commerceAdminToken) missing.push("COMMERCE_ADMIN_TOKEN");
  if (missing.length > 0) {
    writeError(`Missing required environment variable(s): ${missing.join(", ")}`);
    return { exitCode: 2, lastResult: null };
  }

  const source = shopifySource(shopDomain!, shopifyAuth({ accessToken: shopifyToken! }));
  const api = httpApi(commerceApiUrl!, encodeURIComponent(commerceOrgId!), commerceAdminToken!);
  const poll = deps.poll ?? pollShopifyDelta;
  const sleep = deps.sleep ?? (async (ms: number, signal?: AbortSignal) => { await delay(ms, undefined, { signal }); });

  let cursors: ShopifyMirrorCursorState = config.cursorFile
    ? loadCursorFile(config.cursorFile)
    : { products: null, customers: null, orders: null };
  let lastResult: ShopifyDeltaPollResult | null = null;

  for (;;) {
    try {
      const result = await poll({
        source,
        api,
        cursors,
        resources: config.resources,
        overlapSeconds: config.overlapSeconds,
        dryRun: config.dryRun,
        by: config.by,
        liveEvents: false,
      });
      lastResult = result;
      if (!config.dryRun) {
        cursors = result.cursors;
        if (config.cursorFile) saveCursorFile(config.cursorFile, cursors);
      }
      writeLine(JSON.stringify({
        shop: shopDomain,
        orgId: commerceOrgId,
        dryRun: result.dryRun,
        summary: result.summary,
        cursors: result.cursors,
        fetched: {
          products: result.byResource.products.fetched,
          customers: result.byResource.customers.fetched,
          orders: result.byResource.orders.fetched,
        },
      }));
      if (config.once) {
        return { exitCode: result.summary.errors > 0 ? 1 : 0, lastResult };
      }
    } catch (error) {
      writeError(`Shopify mirror poll failed: ${sanitizeCliError(error, secrets)}`);
      if (config.once) return { exitCode: 1, lastResult };
    }

    if (deps.signal?.aborted) return { exitCode: 0, lastResult };
    try {
      await sleep((config.intervalSeconds ?? 60) * 1000, deps.signal);
    } catch {
      return { exitCode: 0, lastResult };
    }
  }
}

if (import.meta.main) {
  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());
  process.on("SIGTERM", () => controller.abort());
  const { exitCode } = await runMirrorCli(process.argv.slice(2), {
    SHOPIFY_SHOP_DOMAIN: process.env.SHOPIFY_SHOP_DOMAIN,
    SHOPIFY_ADMIN_TOKEN: process.env.SHOPIFY_ADMIN_TOKEN,
    COMMERCE_API_URL: process.env.COMMERCE_API_URL,
    COMMERCE_ORG_ID: process.env.COMMERCE_ORG_ID,
    COMMERCE_ADMIN_TOKEN: process.env.COMMERCE_ADMIN_TOKEN,
  }, { signal: controller.signal });
  process.exitCode = exitCode;
}
