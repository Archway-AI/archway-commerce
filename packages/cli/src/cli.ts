#!/usr/bin/env node
import { linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { API_VERSION } from "../../../src/http/api-version.ts";
import { formatInspection, inspectSource } from "./app-inspect.ts";
import { coverageTable, loadAdminSchema, WRITE_TOKEN_GUIDANCE, writeAccessSummary } from "./coverage.ts";
import { doctor, formatChecks, httpUrl } from "./doctor.ts";
import { scanApp } from "./scan.ts";
import { buildPlan, TARGETS } from "./theme/mapper.ts";
import type { Target } from "./theme/mapper.ts";
import { commitWriteFiles, planFiles, preflightWriteFiles, scaffoldFiles } from "./theme/scaffold.ts";
import { scanTheme } from "./theme/scanner.ts";

const adaptUsage = "Usage: archway shopify adapt [app-dir] --api-base-url <url> --org-id <uuid> [--output <path>] [--schema <path>]";
const themeUsage = "Usage: archway shopify migrate-theme [theme-dir] --target <nextjs|hydrogen|astro> [--out <plan-dir>] [--scaffold <scaffold-dir>] [--api-base-url <url>] [--org-id <uuid>]";
const doctorUsage = "Usage: archway doctor [--api-url <url>] [--admin-url <url>] [--json]";
const inspectUsage = "Usage: archway app inspect <source> --api-url <url> --org-id <uuid> [--token <key>] [--json]";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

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
  const apiBaseUrl = values["api-base-url"] === undefined ? null : httpUrl(values["api-base-url"], "--api-base-url");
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

function adapt(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: {
      "api-base-url": { type: "string" }, "org-id": { type: "string" },
      output: { type: "string" }, schema: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(adaptUsage);
    return;
  }
  if (positionals.length > 1) throw new Error(adaptUsage);
  const apiBaseUrl = httpUrl(values["api-base-url"], "--api-base-url");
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

async function doctorCommand(argv: string[]) {
  const { values } = parseArgs({
    args: argv, options: { "api-url": { type: "string" }, "admin-url": { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.help) return console.log(doctorUsage);
  const checks = await doctor({
    apiUrl: httpUrl(values["api-url"] ?? process.env.ARCHWAY_API_URL ?? "http://127.0.0.1:4318", "--api-url"),
    adminUrl: httpUrl(values["admin-url"] ?? process.env.ADMIN_BASE_URL ?? "http://127.0.0.1:3713", "--admin-url"),
    cwd: process.cwd(), env: process.env, nodeVersion: process.version, fetch,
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
  const token = values.token ?? process.env.ARCHWAY_ADMIN_KEY ?? process.env.ARCHWAY_OWNER_KEY;
  if (!token) throw new Error("Pass --token or set ARCHWAY_ADMIN_KEY or ARCHWAY_OWNER_KEY to an owner key");
  const inspection = await inspectSource({ apiUrl: httpUrl(values["api-url"], "--api-url"), orgId: orgIdOf(values["org-id"]), token, source: positionals[0], fetch });
  console.log(values.json ? JSON.stringify(inspection, null, 2) : formatInspection(inspection));
}

type Command = { name: string; usage: string; run(argv: string[]): void | Promise<void> };
const COMMANDS: Command[] = [
  { name: "shopify adapt", usage: adaptUsage, run: adapt },
  { name: "shopify migrate-theme", usage: themeUsage, run: migrateTheme },
  { name: "doctor", usage: doctorUsage, run: doctorCommand },
  { name: "app inspect", usage: inspectUsage, run: appInspect },
];
const usageOf = (group: string) => COMMANDS.filter((c) => c.name === group || c.name.startsWith(`${group} `)).map((c) => c.usage).join("\n");
const help = `${COMMANDS.map((c) => c.usage).join("\n")}\n\nRun archway <command> --help for one command. archway --version prints the version.`;

class UsageError extends Error {}

const argv = process.argv.slice(2);
const command = COMMANDS.find((c) => c.name === argv.slice(0, 2).join(" ")) ?? COMMANDS.find((c) => c.name === argv[0]);

async function main() {
  const [first, second] = argv;
  if (command) return command.run(argv.slice(command.name.split(" ").length));
  if (first === undefined || first === "--help" || first === "-h") return console.log(help);
  if (first === "--version" || first === "-v") return console.log((JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version);
  const group = usageOf(first);
  if (!group) throw new UsageError(`archway: unknown command "${first}"\n${help}`);
  if (second === undefined || second === "--help" || second === "-h") return console.log(group);
  throw new UsageError(`archway ${first}: unknown command "${second}"\n${group}`);
}

main().catch((e: Error & { code?: string }) => {
  if (e instanceof UsageError || !command) console.error(e.message);
  else console.error(`archway ${command.name}: ${e.code?.startsWith("ERR_PARSE_ARGS_") ? command.usage : e.message}`);
  process.exitCode = 1;
});
