// Streaming `archway.migration.v1` canonical NDJSON historical backfill CLI for Archway Commerce.
//
// Reads credentials exclusively from environment variables (never prints tokens):
//   COMMERCE_API_URL       - e.g. http://127.0.0.1:4732
//   COMMERCE_ORG_ID        - target Archway Commerce shop org ID
//   COMMERCE_ADMIN_TOKEN   - Archway Commerce admin bearer token for that org
//
// Usage:
//   node scripts/import-canonical-ndjson.ts --file ./backfill.ndjson [--batch-size 500] [--dry-run] [--by canonical-ndjson-backfill]
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { httpApi } from "../src/importer/api.ts";
import { importCanonicalNdjsonFile } from "../src/importer/canonical-ndjson.ts";
import type { CanonicalImportSummary } from "../src/importer/canonical-ndjson.ts";

export type BackfillCliConfig = {
  file: string;
  batchSize: number;
  dryRun: boolean;
  by: string;
  currency?: string;
};

export function parseBackfillCliArgs(argv: readonly string[]): BackfillCliConfig {
  const { values } = parseArgs({
    args: [...argv],
    allowPositionals: false,
    options: {
      file: { type: "string" },
      "batch-size": { type: "string", default: "500" },
      "dry-run": { type: "boolean", default: false },
      by: { type: "string", default: "canonical-ndjson-backfill" },
      currency: { type: "string" },
    },
  });

  const file = values.file?.trim();
  if (!file) {
    throw new Error("--file <path> is required");
  }

  const batchSize = Number(values["batch-size"]);
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error("--batch-size must be a positive integer");
  }

  const currency = values.currency?.trim().toUpperCase();
  if (currency !== undefined && !/^[A-Z]{3}$/.test(currency)) {
    throw new Error("--currency must be a 3-letter ISO currency code");
  }

  return {
    file,
    batchSize,
    dryRun: values["dry-run"],
    by: values.by.trim() || "canonical-ndjson-backfill",
    ...(currency ? { currency } : {}),
  };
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

export type BackfillCliEnv = {
  COMMERCE_API_URL?: string;
  COMMERCE_ORG_ID?: string;
  COMMERCE_ADMIN_TOKEN?: string;
};

export type RunBackfillCliDeps = {
  runImportFile?: typeof importCanonicalNdjsonFile;
  writeLine?: (line: string) => void;
  writeError?: (line: string) => void;
};

export async function runBackfillCli(
  argv: readonly string[],
  env: BackfillCliEnv,
  deps: RunBackfillCliDeps = {},
): Promise<{ exitCode: number; summary: CanonicalImportSummary | null }> {
  const writeLine = deps.writeLine ?? ((line: string) => process.stdout.write(`${line}\n`));
  const writeError = deps.writeError ?? ((line: string) => process.stderr.write(`${line}\n`));
  const secrets = [env.COMMERCE_ADMIN_TOKEN];

  let config: BackfillCliConfig;
  try {
    config = parseBackfillCliArgs(argv);
  } catch (error) {
    writeError(sanitizeCliError(error, secrets));
    return { exitCode: 2, summary: null };
  }

  const commerceApiUrl = env.COMMERCE_API_URL?.trim();
  const commerceOrgId = env.COMMERCE_ORG_ID?.trim();
  const commerceAdminToken = env.COMMERCE_ADMIN_TOKEN?.trim();

  const missing: string[] = [];
  if (!commerceApiUrl) missing.push("COMMERCE_API_URL");
  if (!commerceOrgId) missing.push("COMMERCE_ORG_ID");
  if (!commerceAdminToken) missing.push("COMMERCE_ADMIN_TOKEN");
  if (missing.length > 0) {
    writeError(`Missing required environment variable(s): ${missing.join(", ")}`);
    return { exitCode: 2, summary: null };
  }

  if (!deps.runImportFile && !existsSync(config.file)) {
    writeError(`Input NDJSON file does not exist: ${config.file}`);
    return { exitCode: 2, summary: null };
  }

  const api = httpApi(commerceApiUrl!, encodeURIComponent(commerceOrgId!), commerceAdminToken!);
  const runImportFile = deps.runImportFile ?? importCanonicalNdjsonFile;

  try {
    const summary = await runImportFile(config.file, {
      api,
      batchSize: config.batchSize,
      dryRun: config.dryRun,
      by: config.by,
      defaultCurrency: config.currency,
    });
    const sanitizedErrors = summary.errors.map((err) => ({
      ...err,
      message: sanitizeCliError(err.message, secrets),
    }));
    const outputSummary: CanonicalImportSummary = { ...summary, errors: sanitizedErrors };
    writeLine(JSON.stringify({
      file: config.file,
      orgId: commerceOrgId,
      dryRun: config.dryRun,
      batchSize: config.batchSize,
      by: config.by,
      summary: outputSummary,
    }));
    const hasFailures = outputSummary.rejected > 0 || outputSummary.errors.length > 0;
    return { exitCode: hasFailures ? 1 : 0, summary: outputSummary };
  } catch (error) {
    writeError(`Canonical NDJSON backfill failed: ${sanitizeCliError(error, secrets)}`);
    return { exitCode: 1, summary: null };
  }
}

if (import.meta.main) {
  const { exitCode } = await runBackfillCli(process.argv.slice(2), {
    COMMERCE_API_URL: process.env.COMMERCE_API_URL,
    COMMERCE_ORG_ID: process.env.COMMERCE_ORG_ID,
    COMMERCE_ADMIN_TOKEN: process.env.COMMERCE_ADMIN_TOKEN,
  });
  process.exitCode = exitCode;
}
