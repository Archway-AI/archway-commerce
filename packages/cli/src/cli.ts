#!/usr/bin/env node
import { linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { API_VERSION } from "../../../src/http/api-version.ts";
import { coverageTable, loadAdminSchema, WRITE_TOKEN_GUIDANCE, writeAccessSummary } from "./coverage.ts";
import { scanApp } from "./scan.ts";
import { buildPlan, TARGETS } from "./theme/mapper.ts";
import type { Target } from "./theme/mapper.ts";
import { commitWriteFiles, planFiles, preflightWriteFiles, scaffoldFiles } from "./theme/scaffold.ts";
import { scanTheme } from "./theme/scanner.ts";

const usage = "Usage: archway shopify adapt [app-dir] --api-base-url <url> --org-id <uuid> [--output <path>] [--schema <path>]";
const themeUsage = "Usage: archway shopify migrate-theme [theme-dir] --target <nextjs|hydrogen|astro> [--out <plan-dir>] [--scaffold <scaffold-dir>] [--api-base-url <url>] [--org-id <uuid>]";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function apiBase(value: string | undefined): string {
  let url: URL;
  try {
    url = new URL(value ?? "");
  } catch {
    throw new Error("--api-base-url must be an absolute HTTP or HTTPS URL");
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("--api-base-url must be an HTTP or HTTPS URL without credentials, a query or a fragment");
  }
  return url.href.replace(/\/+$/, "");
}

function writeConfig(path: string, config: object) {
  const json = JSON.stringify(config, null, 2) + "\n";
  const temporary = mkdtempSync(join(dirname(path), ".archway-adapt-"));
  try {
    const staged = join(temporary, "config.json");
    writeFileSync(staged, json, { mode: 0o600 });
    linkSync(staged, path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    if (lstatSync(path).isFile() && readFileSync(path, "utf8") === json) return;
    throw new Error("The output already exists with different contents. Choose a new --output path.");
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function orgIdOf(value: string | undefined): string {
  const orgId = value?.toLowerCase();
  if (!orgId || !uuid.test(orgId)) throw new Error("--org-id must be the Archway shop's UUID");
  return orgId;
}

function migrateTheme(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      target: { type: "string" }, out: { type: "string" }, scaffold: { type: "string" },
      "api-base-url": { type: "string" }, "org-id": { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(themeUsage);
    return;
  }
  if (positionals.length > 1) throw new Error(themeUsage);
  if (!TARGETS.includes(values.target as Target)) throw new Error("--target must be nextjs, hydrogen, or astro");
  const apiBaseUrl = values["api-base-url"] === undefined ? null : apiBase(values["api-base-url"]);
  const orgId = values["org-id"] === undefined ? null : orgIdOf(values["org-id"]);
  const dir = resolve(positionals[0] ?? ".");
  const out = values.out ? resolve(values.out) : join(dir, "archway-migration");
  const plan = buildPlan(scanTheme(dir), { target: values.target as Target, apiBaseUrl, orgId });
  const scaffold = values.scaffold ? resolve(values.scaffold) : null;
  // Check both directories before writing to either: a conflict in one leaves nothing written in the other.
  const scaffoldPlan = scaffold ? preflightWriteFiles(scaffold, scaffoldFiles(plan)) : null;
  const outPlan = preflightWriteFiles(out, planFiles(plan));
  const scaffolded = scaffoldPlan ? commitWriteFiles(scaffoldPlan) : null;
  const planned = commitWriteFiles(outPlan);
  const s = plan.summary;
  console.log([
    `Templates: ${s.templates}, sections: ${s.sections}, snippets: ${s.snippets}, design tokens: ${s.designTokens}`,
    `Readiness: ${s.auto_mapped} auto_mapped, ${s.ai_assisted} ai_assisted, ${s.manual_review} manual_review`,
    `Manual review items: ${s.manualReview}`,
    `Plan: ${out} (${planned.written} written, ${planned.unchanged} unchanged)`,
    ...(scaffold && scaffolded ? [`Scaffold (${plan.target}): ${scaffold} (${scaffolded.written} written, ${scaffolded.unchanged} unchanged)`] : []),
  ].join("\n"));
}

let command = "archway shopify adapt";

function main(argv: string[]) {
  if (!argv.length || argv[0] === "--help" || argv[0] === "-h") {
    console.log(`${usage}\n${themeUsage}`);
    return;
  }
  if (argv[0] === "shopify" && argv[1] === "migrate-theme") {
    command = "archway shopify migrate-theme";
    migrateTheme(argv.slice(2));
    return;
  }
  if (argv[0] !== "shopify" || argv[1] !== "adapt") throw new Error(usage);
  const { values, positionals } = parseArgs({
    args: argv.slice(2), allowPositionals: true,
    options: {
      "api-base-url": { type: "string" }, "org-id": { type: "string" },
      output: { type: "string" }, schema: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (positionals.length > 1) throw new Error(usage);
  const apiBaseUrl = apiBase(values["api-base-url"]);
  const orgId = orgIdOf(values["org-id"]);
  const dir = resolve(positionals[0] ?? ".");
  const output = values.output ? resolve(values.output) : join(dir, "archway.shopify.json");
  const scan = scanApp(dir);
  const admin = loadAdminSchema(values.schema);
  const report = coverageTable(scan, admin);
  const tokenEnv = "ARCHWAY_ADMIN_TOKEN";
  const writes = writeAccessSummary(scan);
  const needsWrites = writes.writeScopes.length > 0 || writes.mutations.length > 0;
  writeConfig(output, {
    apiBaseUrl, orgId,
    adminApi: { url: `${apiBaseUrl}/admin/v1/orgs/${orgId}`, tokenHeader: "Authorization", tokenPrefix: "Bearer ", tokenEnv },
    adminGraphql: admin.schema ? { url: `${apiBaseUrl}/admin/api/${API_VERSION}/graphql.json`, tokenHeader: "X-Shopify-Access-Token", tokenEnv } : null,
    ...(needsWrites && admin.schema ? { writeTokenGuidance: WRITE_TOKEN_GUIDANCE } : {}),
  });
  console.log(`${report}\n\nConfig: ${output}`);
}

try {
  main(process.argv.slice(2));
} catch (e) {
  const message = (e as NodeJS.ErrnoException).code?.startsWith("ERR_PARSE_ARGS_")
    ? (command === "archway shopify migrate-theme" ? themeUsage : usage)
    : (e as Error).message;
  console.error(`${command}: ${message}`);
  process.exitCode = 1;
}
