#!/usr/bin/env node
import { existsSync, linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { API_VERSION } from "./constants.ts";
import { formatInspection, inspectSource } from "./app-inspect.ts";
import { doctor, formatChecks, httpUrl } from "./doctor.ts";
import { CLIENTS, detectMcpRepoRoot, MCP_CONFIG_MODES, mcpConfig } from "./mcp-config.ts";
import type { Client, McpConfigMode } from "./mcp-config.ts";
import type { Target } from "./theme/mapper.ts";

const adaptUsage = "Usage: archway shopify adapt [app-dir] --api-base-url|--api-url <url> --org-id <uuid> [--output <path>] [--schema <path>]";
const themeUsage = "Usage: archway shopify migrate-theme [theme-dir] --target <nextjs|hydrogen|astro> [--out <plan-dir>] [--scaffold <scaffold-dir>] [--api-base-url|--api-url <url>] [--org-id <uuid>]";
const doctorUsage = "Usage: archway doctor [--api-url <url>] [--admin-url <url>] [--demo] [--json]";
const inspectUsage = "Usage: archway app inspect <source> [--api-url <url>] [--org-id <uuid>] [--token <key>] [--json]";
const mcpConfigUsage = "Usage: archway mcp config [--api-url <url>] [--org-id <uuid>] [--toolsets <csv>] [--client claude-code|cursor|claude-desktop|all] [--mode auto|repo|binary]";
const reconciliationListUsage = "Usage: archway payments reconciliation list [--api-url <url>] [--org-id <uuid>] [--token <key>] [--provider <name>] [--state <state>] [--limit <1-200>] [--cursor <token>] [--json]";
const reconciliationResolveUsage = "Usage: archway payments reconciliation resolve [--api-url <url>] [--org-id <uuid>] [--token <key>] --operation-id <id> --resolution <confirm|refund_or_void|bind_candidate|mark_failed> [--provider-reference-id <id>] --reason <text> [--idempotency-key <key>] [--json]";
const DEMO_ORG_ID = "00000000-0000-4000-8000-000000000001";
const defaultApiUrl = () => process.env.ARCHWAY_API_URL ?? "http://127.0.0.1:4318";
const defaultOrgId = () => process.env.ARCHWAY_ORG_ID ?? process.env.ARCHWAY_ADMIN_TOKEN_ORG ?? DEMO_ORG_ID;
const defaultToken = (value?: string) => value ?? process.env.ARCHWAY_OWNER_KEY ?? process.env.ARCHWAY_ADMIN_KEY ?? process.env.ARCHWAY_ADMIN_TOKEN;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

class MissingPackage extends Error {}

async function load<T>(command: string, importer: () => Promise<T>): Promise<T> {
  try {
    return await importer();
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === "ERR_MODULE_NOT_FOUND" && /Cannot find package '([^']+)'/.exec((e as Error).message)?.[1];
    if (missing) throw new MissingPackage(`archway ${command} requires the ${missing} package. Run pnpm install or install ${missing}.`);
    throw e;
  }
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

function tokenOf(value: string | undefined): string {
  const token = defaultToken(value);
  if (!token) throw new Error("Pass --token or set ARCHWAY_OWNER_KEY (or ARCHWAY_ADMIN_KEY or ARCHWAY_ADMIN_TOKEN) to an owner key");
  return token;
}

function apiBaseUrlOf(values: { "api-base-url"?: string; "api-url"?: string }): string | undefined {
  if (values["api-base-url"] !== undefined && values["api-url"] !== undefined) throw new Error("Pass --api-base-url or --api-url, not both");
  const flag = values["api-url"] === undefined ? "--api-base-url" : "--api-url";
  const value = values["api-base-url"] ?? values["api-url"];
  return value === undefined ? undefined : httpUrl(value, flag);
}

async function migrateTheme(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      target: { type: "string" }, out: { type: "string" }, scaffold: { type: "string" },
      "api-base-url": { type: "string" }, "api-url": { type: "string" }, "org-id": { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(themeUsage);
    return;
  }
  if (positionals.length > 1) throw new Error(themeUsage);
  const [{ buildPlan, TARGETS }, { commitWriteFiles, planFiles, preflightWriteFiles, scaffoldFiles }, { scanTheme }] = await load("shopify migrate-theme", () =>
    Promise.all([import("./theme/mapper.ts"), import("./theme/scaffold.ts"), import("./theme/scanner.ts")]));
  if (!TARGETS.includes(values.target as Target)) throw new Error("--target must be nextjs, hydrogen, or astro");
  const apiBaseUrl = apiBaseUrlOf(values) ?? null;
  const orgId = values["org-id"] === undefined ? null : orgIdOf(values["org-id"]);
  const dir = resolve(positionals[0] ?? ".");
  const out = values.out ? resolve(values.out) : join(dir, "archway-migration");
  const plan = buildPlan(scanTheme(dir), { target: values.target as Target, apiBaseUrl, orgId });
  const scaffold = values.scaffold ? resolve(values.scaffold) : null;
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

async function adapt(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      "api-base-url": { type: "string" }, "api-url": { type: "string" }, "org-id": { type: "string" },
      output: { type: "string" }, schema: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(adaptUsage);
    return;
  }
  if (positionals.length > 1) throw new Error(adaptUsage);
  const apiBaseUrl = apiBaseUrlOf(values) ?? httpUrl(undefined, "--api-base-url");
  const orgId = orgIdOf(values["org-id"]);
  const { coverageTable, loadAdminSchema, WRITE_TOKEN_GUIDANCE, writeAccessSummary } = await load("shopify adapt", () => import("./coverage.ts"));
  const { scanApp } = await load("shopify adapt", () => import("./scan.ts"));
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

async function doctorCommand(argv: string[]) {
  const { values } = parseArgs({
    args: argv, options: { "api-url": { type: "string" }, "admin-url": { type: "string" }, demo: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return console.log(doctorUsage);
  const checks = await doctor({
    apiUrl: values["api-url"], adminUrl: values["admin-url"], demo: values.demo, cwd: process.cwd(), env: process.env, nodeVersion: process.version, fetch,
  });
  console.log(values.json ? JSON.stringify({ ok: !checks.some((c) => c.status === "fail"), checks }, null, 2) : formatChecks(checks));
  if (checks.some((c) => c.status === "fail")) process.exitCode = 1;
}

async function appInspect(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { "api-url": { type: "string" }, "org-id": { type: "string" }, token: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return console.log(inspectUsage);
  if (positionals.length !== 1) throw new Error(inspectUsage);
  const token = tokenOf(values.token);
  const apiUrl = httpUrl(values["api-url"] ?? defaultApiUrl(), "--api-url");
  const inspection = await inspectSource({ apiUrl, orgId: orgIdOf(values["org-id"] ?? defaultOrgId()), token, source: positionals[0], fetch });
  console.log(values.json ? JSON.stringify(inspection, null, 2) : formatInspection(inspection));
}

function mcpConfigCommand(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "api-url": { type: "string" }, "org-id": { type: "string" }, toolsets: { type: "string" },
      client: { type: "string" }, mode: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(mcpConfigUsage);
  const client = values.client ?? "all";
  if (!CLIENTS.includes(client as Client)) throw new Error(`--client must be ${CLIENTS.join(", ")}`);
  const mode = values.mode ?? "auto";
  if (!MCP_CONFIG_MODES.includes(mode as McpConfigMode)) throw new Error(`--mode must be ${MCP_CONFIG_MODES.join(", ")}`);
  const cwd = process.cwd();
  const candidateRoot = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
  const repoRoot = detectMcpRepoRoot(cwd) ?? (existsSync(join(candidateRoot, "packages", "mcp", "src", "cli.ts")) ? candidateRoot : undefined);
  console.log(mcpConfig({
    apiUrl: httpUrl(values["api-url"] ?? defaultApiUrl(), "--api-url"), orgId: orgIdOf(values["org-id"] ?? defaultOrgId()), toolsets: values.toolsets ?? "core",
    client: client as Client, mode: mode as McpConfigMode, cwd, repoRoot, node: process.execPath,
  }));
}

async function paymentsReconciliationList(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "api-url": { type: "string" }, "org-id": { type: "string" }, token: { type: "string" },
      provider: { type: "string" }, state: { type: "string" }, limit: { type: "string" }, cursor: { type: "string" },
      json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(reconciliationListUsage);
  const token = tokenOf(values.token);
  const apiUrl = httpUrl(values["api-url"] ?? defaultApiUrl(), "--api-url");
  const orgId = orgIdOf(values["org-id"] ?? defaultOrgId());
  const { formatReconciliationList, listReconciliation } = await load("payments reconciliation list", () => import("./reconciliation.ts"));
  const result = await listReconciliation({
    apiUrl, orgId, token,
    provider: values.provider, state: values.state, limit: values.limit, cursor: values.cursor,
    fetch,
  });
  console.log(values.json ? JSON.stringify(result, null, 2) : formatReconciliationList(result));
}

async function paymentsReconciliationResolve(argv: string[]) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "api-url": { type: "string" }, "org-id": { type: "string" }, token: { type: "string" },
      "operation-id": { type: "string" }, resolution: { type: "string" }, "provider-reference-id": { type: "string" },
      reason: { type: "string" }, "idempotency-key": { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(reconciliationResolveUsage);
  const token = tokenOf(values.token);
  const apiUrl = httpUrl(values["api-url"] ?? defaultApiUrl(), "--api-url");
  const orgId = orgIdOf(values["org-id"] ?? defaultOrgId());
  const { formatReconciliationResolution, resolveReconciliation } = await load("payments reconciliation resolve", () => import("./reconciliation.ts"));
  const operationId = values["operation-id"] ?? "";
  const resolution = values.resolution ?? "";
  const reason = values.reason ?? "";
  const result = await resolveReconciliation({
    apiUrl, orgId, token, operationId, resolution,
    providerReferenceId: values["provider-reference-id"], reason, idempotencyKey: values["idempotency-key"], fetch,
  });
  console.log(
    values.json
      ? JSON.stringify(result.response, null, 2)
      : formatReconciliationResolution(result, { operationId, resolution, providerReferenceId: values["provider-reference-id"] }),
  );
}

type Command = { name: string; usage: string; run(argv: string[]): void | Promise<void> };
const COMMANDS: Command[] = [
  { name: "shopify adapt", usage: adaptUsage, run: adapt },
  { name: "shopify migrate-theme", usage: themeUsage, run: migrateTheme },
  { name: "doctor", usage: doctorUsage, run: doctorCommand },
  { name: "app inspect", usage: inspectUsage, run: appInspect },
  { name: "mcp config", usage: mcpConfigUsage, run: mcpConfigCommand },
  { name: "payments reconciliation list", usage: reconciliationListUsage, run: paymentsReconciliationList },
  { name: "payments reconciliation resolve", usage: reconciliationResolveUsage, run: paymentsReconciliationResolve },
];
const usageOf = (group: string) => COMMANDS.filter((c) => c.name === group || c.name.startsWith(`${group} `)).map((c) => c.usage).join("\n");
const help = `${COMMANDS.map((c) => c.usage).join("\n")}\n\nRun archway <command> --help for one command. archway --version prints the version.`;

class UsageError extends Error {}

const argv = process.argv.slice(2);
const command =
  COMMANDS.find((c) => c.name === argv.slice(0, 3).join(" ")) ??
  COMMANDS.find((c) => c.name === argv.slice(0, 2).join(" ")) ??
  COMMANDS.find((c) => c.name === argv[0]);

async function main() {
  const [first, second, third] = argv;
  if (command) return command.run(argv.slice(command.name.split(" ").length));
  if (first === undefined || first === "--help" || first === "-h") return console.log(help);
  if (first === "--version" || first === "-v") return console.log((JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version);
  if (second !== undefined) {
    const subGroupName = `${first} ${second}`;
    const subGroup = usageOf(subGroupName);
    if (subGroup) {
      if (third === undefined || third === "--help" || third === "-h") return console.log(subGroup);
      throw new UsageError(`archway ${subGroupName}: unknown command "${third}"\n${subGroup}`);
    }
  }
  const group = usageOf(first);
  if (!group) throw new UsageError(`archway: unknown command "${first}"\n${help}`);
  if (second === undefined || second === "--help" || second === "-h") return console.log(group);
  throw new UsageError(`archway ${first}: unknown command "${second}"\n${group}`);
}

main().catch((e: Error & { code?: string }) => {
  if (e instanceof UsageError || e instanceof MissingPackage || !command) console.error(e.message);
  else console.error(`archway ${command.name}: ${e.code?.startsWith("ERR_PARSE_ARGS_") ? command.usage : e.message}`);
  process.exitCode = 1;
});
