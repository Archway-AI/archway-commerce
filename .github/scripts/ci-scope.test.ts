import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BACKEND_EXEMPT_RULES,
  type ExemptRule,
  classifyChangedFiles,
  decideScope,
  isBackendExemptPath,
  listPullRequestChangedFiles,
  scopeOutputs,
} from "./ci-scope.ts";

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const CI_WORKFLOW_PATH = join(REPO_ROOT, ".github/workflows/ci.yml");
const SCOPE_SCRIPT_PATH = join(REPO_ROOT, ".github/scripts/ci-scope.ts");
const WASM_TEST_PATHS = [join(REPO_ROOT, "src/pricing/engine.test.ts"), join(REPO_ROOT, "src/functions/host-wasm.test.ts")];

type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };
type YamlObject = { [key: string]: YamlValue };

function isYamlObject(value: YamlValue | undefined): value is YamlObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseYaml(source: string): YamlObject {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const anchors = new Map<string, YamlValue>();
  let pos = 0;

  function indentOf(line: string, lineNo: number): number {
    let i = 0;
    while (i < line.length && line[i] === " ") i++;
    if (line[i] === "\t") {
      throw new Error(`YAML line ${lineNo}: tabs are not allowed for indentation`);
    }
    return i;
  }

  function stripInlineComment(text: string): string {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inSingle) {
        if (ch === "'") {
          if (text[i + 1] === "'") {
            i++;
          } else {
            inSingle = false;
          }
        }
      } else if (inDouble) {
        if (ch === "\\") {
          i++;
        } else if (ch === '"') {
          inDouble = false;
        }
      } else if (ch === "'") {
        inSingle = true;
      } else if (ch === '"') {
        inDouble = true;
      } else if (ch === "#" && (i === 0 || /\s/.test(text[i - 1]))) {
        return text.slice(0, i).trimEnd();
      }
    }
    return text.trimEnd();
  }

  function skipIgnorable(): void {
    while (pos < lines.length) {
      const trimmed = lines[pos].trim();
      if (trimmed === "" || trimmed.startsWith("#")) {
        pos++;
      } else {
        break;
      }
    }
  }

  function splitMapping(text: string): [string, string] | null {
    let inSingle = false;
    let inDouble = false;
    let bracketDepth = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inSingle) {
        if (ch === "'") {
          if (text[i + 1] === "'") i++;
          else inSingle = false;
        }
      } else if (inDouble) {
        if (ch === "\\") i++;
        else if (ch === '"') inDouble = false;
      } else if (ch === "'") {
        inSingle = true;
      } else if (ch === '"') {
        inDouble = true;
      } else if (ch === "[") {
        bracketDepth++;
      } else if (ch === "]") {
        bracketDepth = Math.max(0, bracketDepth - 1);
      } else if (ch === ":" && bracketDepth === 0) {
        const next = text[i + 1];
        if (next === undefined || /\s/.test(next)) {
          return [text.slice(0, i).trim(), text.slice(i + 1).trim()];
        }
      }
    }
    return null;
  }

  function splitFlowArray(inner: string): string[] {
    const items: string[] = [];
    let current = "";
    let inSingle = false;
    let inDouble = false;
    let depth = 0;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (inSingle) {
        current += ch;
        if (ch === "'") {
          if (inner[i + 1] === "'") {
            current += inner[++i];
          } else {
            inSingle = false;
          }
        }
      } else if (inDouble) {
        current += ch;
        if (ch === "\\") {
          current += inner[++i] ?? "";
        } else if (ch === '"') {
          inDouble = false;
        }
      } else if (ch === "'") {
        inSingle = true;
        current += ch;
      } else if (ch === '"') {
        inDouble = true;
        current += ch;
      } else if (ch === "[") {
        depth++;
        current += ch;
      } else if (ch === "]") {
        depth--;
        current += ch;
      } else if (ch === "," && depth === 0) {
        items.push(current.trim());
        current = "";
      } else {
        current += ch;
      }
    }
    if (current.trim().length > 0) {
      items.push(current.trim());
    }
    return items;
  }

  function cloneValue(value: YamlValue): YamlValue {
    return structuredClone(value);
  }

  function parseScalar(raw: string, lineNo: number): YamlValue {
    const text = raw.trim();
    if (text.startsWith("*")) {
      const alias = text.slice(1).trim();
      if (!anchors.has(alias)) {
        throw new Error(`YAML line ${lineNo}: unknown alias *${alias}`);
      }
      return cloneValue(anchors.get(alias)!);
    }
    if (text.startsWith("[") && text.endsWith("]")) {
      const inner = text.slice(1, -1).trim();
      if (inner === "") return [];
      return splitFlowArray(inner).map((item) => parseScalar(item, lineNo));
    }
    if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
      return JSON.parse(text) as string;
    }
    if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
      return text.slice(1, -1).replace(/''/g, "'");
    }
    if (text === "true") return true;
    if (text === "false") return false;
    if (text === "null" || text === "~") return null;
    if (/^-?\d+$/.test(text)) return Number(text);
    return text;
  }

  function unquoteKey(rawKey: string, lineNo: number): string {
    const parsed = parseScalar(rawKey, lineNo);
    if (typeof parsed !== "string") {
      return String(parsed);
    }
    return parsed;
  }

  function extractAnchor(raw: string): { anchor?: string; rest: string } {
    const match = /^&([A-Za-z0-9_-]+)(?:\s+(.*))?$/.exec(raw.trim());
    if (!match) return { rest: raw.trim() };
    return { anchor: match[1], rest: (match[2] ?? "").trim() };
  }

  function parseBlockScalar(header: string, parentIndent: number): string {
    const style = header[0];
    const chomp = header[1] ?? "";
    const collected: string[] = [];
    let contentIndent: number | undefined;

    while (pos < lines.length) {
      const line = lines[pos];
      if (line.trim() === "") {
        collected.push("");
        pos++;
        continue;
      }
      const indent = indentOf(line, pos + 1);
      if (indent <= parentIndent) {
        break;
      }
      if (contentIndent === undefined) {
        contentIndent = indent;
      }
      if (indent < contentIndent) {
        break;
      }
      collected.push(line.slice(contentIndent));
      pos++;
    }

    while (collected.length > 0 && collected[collected.length - 1] === "") {
      collected.pop();
    }

    let body: string;
    if (style === "|") {
      body = collected.join("\n");
    } else {
      const folded: string[] = [];
      for (let i = 0; i < collected.length; i++) {
        const current = collected[i];
        if (i === 0) {
          folded.push(current);
        } else if (current === "") {
          folded.push("\n");
        } else if (collected[i - 1] === "") {
          folded.push(current);
        } else {
          folded.push(` ${current}`);
        }
      }
      body = folded.join("");
    }

    if (chomp === "-") return body;
    return body.length > 0 ? `${body}\n` : "";
  }

  function parseValue(rawRest: string, keyIndent: number, lineNo: number): YamlValue {
    const { anchor, rest } = extractAnchor(rawRest);
    let value: YamlValue;

    if (rest === "") {
      pos++;
      skipIgnorable();
      if (pos < lines.length) {
        const nextIndent = indentOf(lines[pos], pos + 1);
        const nextTrimmed = stripInlineComment(lines[pos].slice(nextIndent));
        if (nextIndent > keyIndent) {
          value = parseNode(nextIndent);
        } else if (nextIndent === keyIndent && (nextTrimmed === "-" || nextTrimmed.startsWith("- "))) {
          value = parseSequence(nextIndent);
        } else {
          value = null;
        }
      } else {
        value = null;
      }
    } else if (/^[|>][+-]?$/.test(rest)) {
      pos++;
      value = parseBlockScalar(rest, keyIndent);
    } else {
      pos++;
      value = parseScalar(rest, lineNo);
    }

    if (anchor) {
      anchors.set(anchor, cloneValue(value));
    }
    return value;
  }

  function parseMapping(mapIndent: number, seed: YamlObject = {}): YamlObject {
    const obj: YamlObject = seed;
    while (true) {
      skipIgnorable();
      if (pos >= lines.length) break;
      const lineNo = pos + 1;
      const indent = indentOf(lines[pos], lineNo);
      if (indent < mapIndent) break;
      if (indent > mapIndent) {
        throw new Error(`YAML line ${lineNo}: unexpected indentation ${indent} (expected ${mapIndent})`);
      }
      const trimmed = stripInlineComment(lines[pos].slice(indent));
      if (trimmed === "-" || trimmed.startsWith("- ")) break;
      const kv = splitMapping(trimmed);
      if (!kv) {
        throw new Error(`YAML line ${lineNo}: expected mapping entry, got ${JSON.stringify(trimmed)}`);
      }
      const key = unquoteKey(kv[0], lineNo);
      obj[key] = parseValue(kv[1], mapIndent, lineNo);
    }
    return obj;
  }

  function parseSequence(seqIndent: number): YamlValue[] {
    const items: YamlValue[] = [];
    while (true) {
      skipIgnorable();
      if (pos >= lines.length) break;
      const lineNo = pos + 1;
      const indent = indentOf(lines[pos], lineNo);
      if (indent < seqIndent) break;
      if (indent > seqIndent) {
        throw new Error(`YAML line ${lineNo}: unexpected sequence indentation ${indent} (expected ${seqIndent})`);
      }
      const trimmed = stripInlineComment(lines[pos].slice(indent));
      if (trimmed !== "-" && !trimmed.startsWith("- ")) break;
      const afterDash = trimmed.slice(1).trim();
      const { anchor, rest } = extractAnchor(afterDash);
      let item: YamlValue;

      if (rest === "") {
        pos++;
        skipIgnorable();
        if (pos < lines.length && indentOf(lines[pos], pos + 1) > seqIndent) {
          item = parseNode(indentOf(lines[pos], pos + 1));
        } else {
          item = null;
        }
      } else {
        const kv = splitMapping(rest);
        if (kv) {
          const itemIndent = seqIndent + 2;
          const seed: YamlObject = {};
          seed[unquoteKey(kv[0], lineNo)] = parseValue(kv[1], itemIndent, lineNo);
          item = parseMapping(itemIndent, seed);
        } else {
          pos++;
          item = parseScalar(rest, lineNo);
        }
      }

      if (anchor) {
        anchors.set(anchor, cloneValue(item));
      }
      items.push(item);
    }
    return items;
  }

  function parseNode(expectedIndent: number): YamlValue {
    skipIgnorable();
    if (pos >= lines.length) return null;
    const lineNo = pos + 1;
    const indent = indentOf(lines[pos], lineNo);
    if (indent < expectedIndent) return null;
    const trimmed = stripInlineComment(lines[pos].slice(indent));
    if (trimmed === "-" || trimmed.startsWith("- ")) {
      return parseSequence(indent);
    }
    return parseMapping(indent);
  }

  const parsed = parseNode(0);
  if (!isYamlObject(parsed)) {
    throw new Error("Expected top-level YAML mapping");
  }
  return parsed;
}

type JobDef = {
  needs?: string | string[];
  if?: string;
  "runs-on"?: string;
  services?: YamlObject;
  outputs?: Record<string, string>;
  steps?: Array<Record<string, YamlValue>>;
};

function getJobs(workflow: YamlObject): Record<string, JobDef> {
  assert.ok(isYamlObject(workflow.jobs), "workflow must define jobs");
  return workflow.jobs as unknown as Record<string, JobDef>;
}

function normalizeNeeds(needs: string | string[] | undefined): string[] {
  if (!needs) return [];
  return Array.isArray(needs) ? needs : [needs];
}

function getStep(job: JobDef, name: string): Record<string, YamlValue> {
  const step = (job.steps ?? []).find((candidate) => candidate.name === name);
  assert.ok(step, `expected step named "${name}"`);
  return step;
}

type EvalContext = {
  github: {
    event_name: string;
    ref: string;
    run_attempt: number;
    event: { forced: boolean };
  };
  needs: Record<string, { result: string; outputs: Record<string, string> }>;
  steps?: Record<string, { outputs: Record<string, string> }>;
  cancelled: boolean;
};

function unwrapExpression(raw: string): string {
  const trimmed = raw.trim();
  const match = /^\$\{\{\s*([\s\S]*?)\s*\}\}$/.exec(trimmed);
  return match ? match[1] : trimmed;
}

function resolveIdentifier(expr: string, ctx: EvalContext): unknown {
  if (expr === "always()") return true;
  if (expr === "cancelled()") return ctx.cancelled;
  if (expr.startsWith("'") && expr.endsWith("'")) {
    return expr.slice(1, -1).replace(/''/g, "'");
  }
  if (/^-?\d+$/.test(expr)) return Number(expr);
  if (expr === "true") return true;
  if (expr === "false") return false;

  const parts = expr.split(".");
  let current: unknown = { github: ctx.github, needs: ctx.needs, steps: ctx.steps ?? {} };
  for (const part of parts) {
    if (current && typeof current === "object" && part in (current as Record<string, unknown>)) {
      current = (current as Record<string, unknown>)[part];
    } else {
      return "";
    }
  }
  return current ?? "";
}

function evaluateExpression(rawExpr: string, ctx: EvalContext): boolean {
  const expr = unwrapExpression(rawExpr);
  const clauses = expr.split("&&").map((part) => part.trim());
  for (const clause of clauses) {
    if (clause.includes("!=")) {
      const [left, right] = clause.split("!=").map((part) => part.trim());
      if (resolveIdentifier(left, ctx) === resolveIdentifier(right, ctx)) return false;
    } else if (clause.includes("==")) {
      const [left, right] = clause.split("==").map((part) => part.trim());
      if (resolveIdentifier(left, ctx) !== resolveIdentifier(right, ctx)) return false;
    } else if (clause.startsWith("!")) {
      if (Boolean(resolveIdentifier(clause.slice(1).trim(), ctx))) return false;
    } else {
      if (!Boolean(resolveIdentifier(clause, ctx))) return false;
    }
  }
  return true;
}

function shouldJobRun(job: JobDef, ctx: EvalContext): boolean {
  const needed = normalizeNeeds(job.needs);
  if (job.if) {
    const unwrapped = unwrapExpression(job.if);
    const hasStatusFunction = /\b(always|cancelled|success|failure)\(\)/.test(unwrapped);
    if (!hasStatusFunction && needed.some((dep) => ctx.needs[dep]?.result !== "success")) {
      return false;
    }
    return evaluateExpression(job.if, ctx);
  }
  return needed.every((dep) => ctx.needs[dep]?.result === "success");
}

function runGateScript(gateScript: string, backendNeeds: Record<string, { result: string; outputs?: Record<string, string> }>, eventName = "pull_request"): {
  status: number;
  stderr: string;
} {
  try {
    execFileSync("bash", ["-euo", "pipefail", "-c", gateScript], {
      env: { ...process.env, GITHUB_EVENT_NAME: eventName, BACKEND_NEEDS: JSON.stringify(backendNeeds) },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, stderr: "" };
  } catch (error) {
    const err = error as Error & { status?: number; stderr?: string | Buffer };
    const stderr =
      typeof err.stderr === "string"
        ? err.stderr
        : err.stderr instanceof Buffer
          ? err.stderr.toString("utf8")
          : err.message;
    return { status: err.status ?? 1, stderr };
  }
}

function simulateWorkflow(
  workflow: YamlObject,
  input: {
    eventName: string;
    ref?: string;
    changedFiles?: readonly string[];
    gitDiffError?: string;
    sameTree?: boolean;
    dedupeSkip?: boolean;
  },
): {
  decision: ReturnType<typeof decideScope>;
  results: Record<string, string>;
  gateExitStatus: number;
  gateStderr: string;
  ranShardCoverage: boolean;
  ranSameTree: boolean;
} {
  const jobs = getJobs(workflow);
  const jobNames = Object.keys(jobs);
  const ctx: EvalContext = {
    github: {
      event_name: input.eventName,
      ref: input.ref ?? "refs/pull/1/merge",
      run_attempt: 1,
      event: { forced: false },
    },
    needs: {},
    cancelled: false,
  };

  const decision = decideScope({
    eventName: input.eventName,
    changedFiles: input.changedFiles,
    gitDiffError: input.gitDiffError,
  });

  const ordered: string[] = [];
  const visited = new Set<string>();
  function visit(name: string): void {
    if (visited.has(name)) return;
    visited.add(name);
    for (const dep of normalizeNeeds(jobs[name]?.needs)) {
      visit(dep);
    }
    ordered.push(name);
  }
  for (const name of jobNames) visit(name);

  let gateExitStatus = -1;
  let gateStderr = "";
  let ranShardCoverage = false;
  let ranSameTree = false;

  for (const name of ordered) {
    const job = jobs[name];
    const runs = shouldJobRun(job, ctx);
    if (!runs) {
      ctx.needs[name] = { result: "skipped", outputs: {} };
      continue;
    }

    if (name === "scope") {
      ctx.needs[name] = { result: "success", outputs: scopeOutputs(decision) };
    } else if (name === "dedupe") {
      ctx.needs[name] = { result: "success", outputs: { skip: input.dedupeSkip ? "true" : "false" } };
    } else if (name.startsWith("test-shard-")) {
      const index = name.slice("test-shard-".length);
      ctx.needs[name] = { result: "success", outputs: { shard: `${index}/8` } };
    } else if (name === "gate") {
      const gateNeeds = Object.fromEntries(
        normalizeNeeds(job.needs).map((dep) => [dep, ctx.needs[dep]]),
      );
      const gateStep = getStep(job, "Require all backend checks to pass");
      const check = runGateScript(String(gateStep.run), gateNeeds, input.eventName);
      gateExitStatus = check.status;
      gateStderr = check.stderr;

      const shardStep = getStep(job, "Verify shard coverage");
      const shardIf = typeof shardStep.if === "string" ? shardStep.if : "true";
      ranShardCoverage = check.status === 0 && evaluateExpression(shardIf, ctx);

      const compareStep = getStep(job, "Compare the merge tree with the head tree");
      const compareRan =
        check.status === 0 &&
        evaluateExpression(typeof compareStep.if === "string" ? compareStep.if : "true", ctx);
      const stepCtx: EvalContext = {
        ...ctx,
        steps: {
          tree: { outputs: { same: compareRan && (input.sameTree ?? true) ? "true" : "" } },
        },
      };
      const sameTreeStep = getStep(job, "same-tree");
      ranSameTree =
        check.status === 0 &&
        evaluateExpression(typeof sameTreeStep.if === "string" ? sameTreeStep.if : "true", stepCtx);

      ctx.needs[name] = { result: check.status === 0 ? "success" : "failure", outputs: {} };
    } else {
      ctx.needs[name] = { result: "success", outputs: {} };
    }
  }

  return {
    decision,
    results: Object.fromEntries(Object.entries(ctx.needs).map(([k, v]) => [k, v.result])),
    gateExitStatus,
    gateStderr,
    ranShardCoverage,
    ranSameTree,
  };
}

function gitIn(cwd: string, args: readonly string[]): string {
  // Synthetic fixture commits should never load the developer's signer or hooks.
  return execFileSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trim();
}

function writeRepoFile(repoDir: string, relativePath: string, contents: string): void {
  const fullPath = join(repoDir, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, contents, "utf8");
}

function initTempGitRepo(rootDir: string): string {
  const repoDir = join(rootDir, "origin");
  mkdirSync(repoDir, { recursive: true });
  gitIn(repoDir, ["init", "-b", "main"]);
  gitIn(repoDir, ["config", "user.name", "CI Test"]);
  gitIn(repoDir, ["config", "user.email", "ci-test@example.com"]);
  writeRepoFile(repoDir, "src/server.ts", "export const v = 1;\n");
  writeRepoFile(repoDir, "apps/admin/src/app/page.tsx", "export default function Page() { return null; }\n");
  writeRepoFile(repoDir, "docs/testing.md", "# Testing\n");
  gitIn(repoDir, ["add", "."]);
  gitIn(repoDir, ["commit", "-m", "initial"]);
  return repoDir;
}


// The guard behind BACKEND_EXEMPT_RULES. It finds every docs/ and apps/admin path that the code the backend jobs run names (the tests, the scripts
// they call, packages, the typechecked tree) and treats each one as a string prefix of the files it reads: "docs" from a docs/**/*.md glob covers
// all of docs/, and apps/admin/x.ts covers apps/admin/x.d.ts too. A comment that names a file counts; a comment that only says apps/admin does not.
// Admin code a backend file names is read too, so its relative and @/ imports are followed.
const BACKEND_SOURCE_ROOTS = ["src", "scripts", "conformance", "packages", "load", ".github/scripts", "package.json", "tsconfig.json", "tsconfig.ci.json"];
// ci-scope.ts and this file name admin and docs paths only as classifier inputs.
const NOT_READERS = new Set([".github/scripts/ci-scope.ts", ".github/scripts/ci-scope.test.ts"]);
const CODE_FILE = /\.(?:[cm]?[jt]sx?)$/;
const PATH_REFERENCE = /(?<![\w.-])(docs|apps\/admin)(?![\w.-])((?:\/[\w.@()[\]+-]*)*)/g;
const SPLIT_ADMIN_REFERENCE = /["'`](?:[./]*\/)?apps["'`]\s*,\s*["'`]admin(?![\w.-])((?:\/[\w.@()[\]+-]*)*)/g;
const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']((?:\.{1,2}|@)\/[^"']+)["']/gm;

/**
 * Files that hold apps/admin in a variable, so the scan cannot see what they join onto it. Each was read by hand; `reads` is what the backend jobs
 * make it read. The sha256 pins the reviewed text: any edit fails the guard until someone reads the file again and updates the entry.
 */
const REVIEWED_READERS: readonly { file: string; sha256: string; reads: readonly string[]; why: string }[] = [
  {
    file: "scripts/verify/safety.ts",
    sha256: "0af0cfece1ac885fc1b21b9ddb0a37e228cbd045615b296e5f97892af0b7eff1",
    reads: ["apps/admin/.env"],
    why: "envFileLiveKeys lists apps/admin and reads only its .env* files",
  },
  {
    file: "scripts/verify/ui-family.ts",
    sha256: "1b5487e382b65ec6064e1db11f5ffa4d0e9df42346962f3e8ace42c18c06f103",
    reads: ["apps/admin/tests/e2e", "apps/admin/scripts/", "apps/admin/AGENTS.md", "apps/admin/playwright"],
    why: "tests list apps/admin/tests/e2e through specFiles(); the engine scripts, AGENTS.md and the Playwright configs are read only by `pnpm verify ui`, which no CI job runs",
  },
  {
    file: "scripts/verify/suites/ui.ts",
    sha256: "abd886afd0fb9f2fd6bbe57bcf8d1ad7baa2adae2679631b2ddba97d85ff398b",
    reads: [],
    why: "names apps/admin only as the cwd of commands that suites.test.ts plans and never runs",
  },
  {
    file: "scripts/verify/round2-p2.test.ts",
    sha256: "2299265400795911773814bf68221242f9edaeda3ba720ca6f86eeaca5eb3a42",
    reads: [],
    why: "writes and reads apps/admin/.env.local under a temporary root, never the repository's",
  },
];

function stripJsComments(text: string): string {
  return text.replace(/(^|\s)\/\*[\s\S]*?\*\//g, "$1").replace(/(^|[\s;{}(),])\/\/.*$/gm, "$1");
}

function trimReference(raw: string): string {
  return raw.replace(/[./)]+$/, "");
}

/** The docs/ and apps/admin prefixes one source file names. */
function pathReferences(text: string, isCode: boolean): string[] {
  const code = isCode ? stripJsComments(text) : text;
  const refs = new Set<string>();
  for (const match of text.matchAll(PATH_REFERENCE)) {
    if (match[2].replace(/[./)]/g, "") !== "") refs.add(trimReference(match[1] + match[2]));
  }
  for (const match of code.matchAll(PATH_REFERENCE)) refs.add(trimReference(match[1] + match[2]));
  for (const match of code.matchAll(SPLIT_ADMIN_REFERENCE)) refs.add(trimReference("apps/admin" + match[1]));
  return [...refs].flatMap((ref) => (CODE_FILE.test(ref) ? [ref, ref.replace(CODE_FILE, "")] : [ref]));
}

function resolveAdminImport(fromFile: string, specifier: string, root: string): string | undefined {
  const base = specifier.startsWith("@/") ? posix.join("apps/admin/src", specifier.slice(2)) : posix.join(posix.dirname(fromFile), specifier);
  return ["", ".ts", ".tsx", ".mts", ".mjs", ".js", "/index.ts", "/index.tsx"]
    .map((suffix) => base + suffix)
    .find((candidate) => existsSync(join(root, candidate)) && statSync(join(root, candidate)).isFile());
}

/** Every docs/ and apps/admin prefix the backend jobs read, with where each was found, plus any reviewed reader whose text changed. */
function backendReads(root: string, extraSources: readonly { file: string; text: string }[] = []): { reads: Map<string, string[]>; stale: string[] } {
  const reads = new Map<string, string[]>();
  const stale: string[] = [];
  const add = (ref: string, site: string) => reads.set(ref, [...(reads.get(ref) ?? []), site]);
  const tracked = execFileSync("git", ["ls-files", "-z", "--", ...BACKEND_SOURCE_ROOTS], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter((file) => file && !NOT_READERS.has(file) && !file.includes("node_modules/") && !/\.(?:png|jpe?g|gif|webp|wasm|ico|pdf)$/.test(file));
  const sources = [...tracked.map((file) => ({ file, text: readFileSync(join(root, file), "utf8") })), ...extraSources];
  for (const { file, text } of sources) {
    const reviewed = REVIEWED_READERS.find((entry) => entry.file === file);
    if (reviewed) {
      const sha256 = createHash("sha256").update(text).digest("hex");
      if (sha256 !== reviewed.sha256) stale.push(`${file} changed (sha256 ${sha256}): read it again and update its REVIEWED_READERS entry`);
      for (const ref of reviewed.reads) add(ref, `${file} (reviewed)`);
      continue;
    }
    for (const ref of pathReferences(text, CODE_FILE.test(file))) add(ref, file);
  }
  const followed = new Set<string>();
  const queue = [...reads.keys()].filter((ref) => ref.startsWith("apps/admin/") && CODE_FILE.test(ref));
  while (queue.length > 0) {
    const adminFile = queue.pop()!;
    if (followed.has(adminFile) || !existsSync(join(root, adminFile)) || !statSync(join(root, adminFile)).isFile()) continue;
    followed.add(adminFile);
    for (const match of readFileSync(join(root, adminFile), "utf8").matchAll(IMPORT_SPECIFIER)) {
      const target = resolveAdminImport(adminFile, match[1], root);
      if (!target) {
        add(posix.dirname(adminFile), `${adminFile} imports ${match[1]}, which did not resolve`);
        continue;
      }
      for (const ref of [target, target.replace(CODE_FILE, "")]) add(ref, `${adminFile} imports it`);
      queue.push(target);
    }
  }
  return { reads, stale };
}

/** Each read prefix that lands on a file a rule would exempt. */
function exemptRuleViolations(reads: ReadonlyMap<string, readonly string[]>, rules: readonly ExemptRule[]): string[] {
  const violations: string[] = [];
  for (const [ref, sites] of reads) {
    for (const rule of rules) {
      const overlaps = rule.prefix.endsWith("/") ? ref.startsWith(rule.prefix) || rule.prefix.startsWith(ref) : rule.prefix.startsWith(ref);
      if (overlaps && !(rule.except ?? []).some((prefix) => ref.startsWith(prefix))) {
        violations.push(`${ref} (read by ${sites.join(", ")}) falls under exempt rule ${rule.prefix}`);
      }
    }
  }
  return violations;
}

const workflow = parseYaml(readFileSync(CI_WORKFLOW_PATH, "utf8"));
const jobs = getJobs(workflow);

describe("ci.yml workflow structure", () => {
  test("on.pull_request has no paths or paths-ignore filter so required checks always report", () => {
    assert.ok(isYamlObject(workflow.on), "workflow.on must be a mapping");
    assert.ok("pull_request" in workflow.on, "workflow.on must trigger on pull_request");
    const pr = workflow.on.pull_request;
    if (isYamlObject(pr)) {
      assert.equal("paths" in pr, false, "pull_request must not define paths");
      assert.equal("paths-ignore" in pr, false, "pull_request must not define paths-ignore");
    } else {
      assert.equal(pr, null);
    }
  });

  test("dedupe requires success for every job plus the gate same-tree proof", () => {
    const findStep = (jobs.dedupe.steps ?? []).find((step) => step.id === "find");
    const predicate = /jq -e '([\s\S]+?)' >\/dev\/null/.exec(String(findStep?.run));
    assert.ok(predicate, "expected the jq -e job predicate in the dedupe find step");
    const complete = Object.keys(jobs).filter(name => name !== "dedupe").map(name => ({
      name, conclusion: "success", steps: name === "gate" ? [{ name: "same-tree", conclusion: "success" }] : [],
    }));
    const proves = (list: typeof complete) => execFileSync("jq", ["-r", predicate[1]], {
      input: JSON.stringify({ jobs: list }), encoding: "utf8",
    }).trim() === "true";
    assert.ok(proves(complete));
    for (const job of complete) {
      const rest = complete.filter(other => other !== job);
      assert.equal(proves(rest), false, job.name);
      for (const conclusion of ["skipped", "failure", "cancelled"]) {
        assert.equal(proves([...rest, { ...job, conclusion }]), false, job.name);
      }
    }
    assert.equal(proves(complete.map(job => ({ ...job, steps: [] }))), false);
    assert.equal(proves(complete.map(job => ({ ...job, steps: [{ name: "same-tree", conclusion: "skipped" }] }))), false);
  });

  test("admin uses the Commerce pool with Ubuntu fallback and depends on dedupe and scope", () => {
    assert.equal(jobs.admin["runs-on"], `\${{ fromJSON(github.event.pull_request.head.repo.fork && '"ubuntu-latest"' || vars.ARCHWAYAI_CI_POOL || '"ubuntu-latest"') }}`);
    assert.equal(jobs.admin["runs-on"], jobs["backend-checks"]["runs-on"]);
    const step = String(getStep(jobs.admin, "Typecheck, lint, unit tests and production build").run);
    for (const command of ["run typecheck", "run lint", "test", "run build"]) {
      assert.ok(step.includes(`pnpm --filter @archway-ai/commerce-admin ${command}`));
    }
    assert.match(step, /run typecheck --project "\$checks\/apps\/admin"/);
    assert.match(step, /wait "\$pid" \|\| status=1/);
    assert.match(step, /exit "\$status"/);
    assert.deepEqual(normalizeNeeds(jobs.admin.needs), ["dedupe", "scope"]);
  });

  test("scope runs on ubuntu-latest with fetch-depth 0 and runs ci-scope.ts", () => {
    assert.ok(jobs.scope, "scope job must exist");
    assert.equal(jobs.scope["runs-on"], "ubuntu-latest");
    assert.deepEqual(normalizeNeeds(jobs.scope.needs), ["dedupe"]);
    const checkout = (jobs.scope.steps ?? []).find((step) => step.uses === "actions/checkout@v7");
    assert.ok(checkout && isYamlObject(checkout.with));
    assert.equal(checkout.with["fetch-depth"], 0);
    const classify = getStep(jobs.scope, "Classify changed paths");
    assert.equal(classify.id, "classify");
    assert.equal(classify.run, "node .github/scripts/ci-scope.ts");
  });

  test("scope scans every PR for secrets with a pinned gitleaks verified before extraction", () => {
    const scan = getStep(jobs.scope, "Secret scan (gitleaks)");
    assert.equal(scan.run, "bash .github/scripts/run-gitleaks.sh");
    assert.equal("if" in scan, false, "the scan must not be conditional");
    assert.equal("continue-on-error" in scan, false, "a finding must fail the job");
    const script = readFileSync(join(REPO_ROOT, ".github/scripts/run-gitleaks.sh"), "utf8");
    assert.match(script, /^version=8\.30\.1$/m);
    assert.match(script, /^sha256=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb$/m);
    const verify = script.indexOf("sha256sum -c -");
    const extract = script.indexOf("tar -xzf");
    assert.ok(verify > 0 && verify < extract, "the archive must be verified before it is extracted");
    assert.match(script, /mktemp -d "\$\{RUNNER_TEMP:\?/);
    assert.match(script, /gitleaks" dir \. --config \.gitleaks\.toml --no-banner --redact$/m);
    assert.match(
      script,
      /^if git rev-parse --verify --quiet HEAD\^2 >\/dev\/null; then\n  "\$work\/bin\/gitleaks" git --config \.gitleaks\.toml --no-banner --redact --log-opts="HEAD\^1\.\.HEAD\^2" \.\nfi$/m,
      "every commit of the pull request must be scanned on a merge commit",
    );
  });

  test("admin enforces OSS hygiene after install because admin-only PRs skip backend-checks", () => {
    const steps = jobs.admin.steps ?? [];
    const install = steps.findIndex((step) => String(step.run ?? "").startsWith("pnpm install"));
    const hygiene = steps.findIndex((step) => step.name === "OSS hygiene");
    assert.ok(install >= 0 && hygiene > install, "OSS hygiene must run after pnpm install");
    assert.equal(steps[hygiene].run, "node scripts/oss-hygiene.ts");
    assert.equal("if" in steps[hygiene], false);
    assert.equal("continue-on-error" in steps[hygiene], false);
  });

  test("all database jobs check the same disposable Postgres 18 service", () => {
    const postgres = jobs["backend-checks"].services?.postgres;
    assert.ok(isYamlObject(postgres));
    assert.equal(postgres.image, "mirror.gcr.io/library/postgres:18");
    assert.match(String(postgres.options), /--tmpfs \/var\/lib\/postgresql:/);
    assert.deepEqual(postgres.volumes, ["${{ github.workspace }}:${{ github.workspace }}:ro"]);
    for (const [name, job] of Object.entries(jobs)) {
      if (name !== "backend-checks" && name !== "admin-browser-smoke" && name !== "rust-wasm" && name !== "pressure" && !name.startsWith("test-shard-")) continue;
      assert.deepEqual(job.services?.postgres, postgres);
      const step = getStep(job, "Check the disposable Postgres service and install clients");
      assert.match(String(step.run), /docker exec -i/);
      assert.doesNotMatch(String(step.run), /docker run/);
    }
  });

  test("admin-browser-smoke runs on ubuntu-latest with Postgres 18, installs Chromium, boots engine + Admin, and runs the 2-spec smoke subset", () => {
    const smoke = jobs["admin-browser-smoke"];
    assert.ok(smoke, "admin-browser-smoke job must exist");
    assert.equal(smoke["runs-on"], "ubuntu-latest");
    assert.deepEqual(normalizeNeeds(smoke.needs), ["dedupe", "scope"]);
    assert.deepEqual(smoke.services?.postgres, jobs["backend-checks"].services?.postgres);
    assert.equal(jobs.scope.outputs?.run_admin_browser_smoke, "${{ steps.classify.outputs.run_admin_browser_smoke }}");
    const installChromium = getStep(smoke, "Install Playwright Chromium");
    assert.match(String(installChromium.run), /playwright install --with-deps chromium/);
    const buildAdmin = getStep(smoke, "Build Admin production bundle");
    assert.equal(buildAdmin.run, "pnpm --filter @archway-ai/commerce-admin run build");
    const smokeStep = getStep(smoke, "Run Admin browser smoke suite");
    const smokeRun = String(smokeStep.run);
    assert.match(smokeRun, /apps\/admin\/scripts\/e2e-database-guard\.mjs/);
    assert.match(smokeRun, /sh scripts\/db-reset\.sh "\$db_name"/);
    assert.match(smokeRun, /node apps\/admin\/scripts\/e2e-engine\.mjs/);
    assert.match(smokeRun, /\.next\/standalone\/apps\/admin\/server\.js/);
    assert.match(smokeRun, /tests\/e2e\/admin\.spec\.ts/);
    assert.match(smokeRun, /tests\/e2e\/reconciliation-and-refund-recovery\.spec\.ts/);
    assert.equal("continue-on-error" in smokeStep, false);
    assert.ok(normalizeNeeds(jobs.gate.needs).includes("admin-browser-smoke"));
  });

  test("each test shard creates commerce_ci before privilege setup", () => {
    for (let i = 1; i <= 8; i++) {
      const name = `test-shard-${i}`;
      const step = getStep(jobs[name], "Bootstrap the disposable PG18 service");
      assert.match(String(step.run), /^createdb commerce_ci\npnpm db:privileges:setup --expect-db commerce_ci --expect-host 127\.0\.0\.1$/m, name);
    }
  });

  test("backend-checks depends on dedupe and scope and runs ci-scope.test.ts and guardrails", () => {
    assert.deepEqual(normalizeNeeds(jobs["backend-checks"].needs), ["dedupe", "scope"]);
    const step = getStep(jobs["backend-checks"], "Backend checks and isolated conformance suites");
    assert.equal(step.run, "bash .github/scripts/backend-checks.sh");
    const driver = readFileSync(join(REPO_ROOT, ".github/scripts/backend-checks.sh"), "utf8");
    for (const command of [
      "pnpm check:guardrails", "pnpm exec tsc -p tsconfig.ci.json", "pnpm --filter @archway-ai/mcp run typecheck",
      "pnpm --filter @archway-ai/mcp run lint", "pnpm --filter @archway-ai/mcp test", ".github/scripts/preview-cron.test.ts",
      ".github/scripts/ci-scope.test.ts", "pnpm conformance\n", "pnpm conformance:discovery", "pnpm conformance:events",
      "node scripts/seed-mockshop.ts --second-shop", "prototype-not-a-secret second-conformance-shop",
      "node scripts/shopify-events/seed-engine.ts", "node conformance/cart/flow.ts", "pnpm invariants", "pnpm check:rls-money",
      "node scripts/generate-compatibility-matrix.ts --check", "node conformance/reference/run.ts",
      'DATABASE_URL="$cluster/commerce_matrix" node scripts/verify/stripe-sandbox-harness.ts --simulate',
      "scripts/compatibility-matrix.test.ts", "scripts/release-smoke.test.ts", "scripts/tour.test.ts",
      "examples/shopify-app-webhook-loop/index.test.ts", "examples/storefront-to-refund/index.test.ts",
      "examples/shopify-import-rehearsal/index.test.ts",
    ]) assert.ok(driver.includes(command), command);
    assert.equal(driver.match(/pnpm db:reset/g)?.length, 1);
    assert.deepEqual(driver.match(/CREATE DATABASE \w+ TEMPLATE commerce_ci_template/g), [
      "CREATE DATABASE commerce_ci TEMPLATE commerce_ci_template",
      "CREATE DATABASE commerce_events TEMPLATE commerce_ci_template",
      "CREATE DATABASE commerce_cart TEMPLATE commerce_ci_template",
    ]);
    assert.match(driver, /wait_all "\$api_pid" "\$events_pid" "\$cart_pid" "\$rls_pid"/);
    assert.match(driver, /wait_all "\$suites" "\$guards" "\$types" "\$operator" "\$workflow" "\$gates"/);
    assert.match(driver, /wait "\$pid" \|\| status=1/);
  });

  test("pressure runs once alongside the other backend jobs", () => {
    assert.deepEqual(normalizeNeeds(jobs.pressure.needs), ["dedupe", "scope"]);
    assert.equal(jobs.pressure["runs-on"], jobs["backend-checks"]["runs-on"]);
    assert.equal(getStep(jobs.pressure, "Pressure").run, "pnpm pressure --runs 1");
  });

  test("rust-wasm runs once on the pool with Ubuntu fallback, runs cargo test in every crate, checks both Wasm rebuilds and the reconciler end to end, and feeds gate", () => {
    const rustJob = jobs["rust-wasm"];
    assert.ok(rustJob, "rust-wasm job must exist");
    assert.equal(rustJob["runs-on"], jobs.admin["runs-on"]);
    const toolchain = { RUSTUP_TOOLCHAIN: "1.95.0" };
    assert.deepEqual(getStep(rustJob, "cargo deny and cargo audit").env, toolchain);
    assert.deepEqual(getStep(rustJob, "Reconciler end to end").env, toolchain);
    assert.deepEqual(normalizeNeeds(rustJob.needs), ["dedupe", "scope"]);
    const rustStep = getStep(rustJob, "Rust toolchains for every crate under crates/");
    assert.match(String(rustStep.run), /rustup toolchain install/);
    assert.match(String(rustStep.run), /crates\/pricing crates\/function-host crates\/reconciler/);
    const cargoTests = String(getStep(rustJob, "Cargo tests for every crate").run);
    assert.match(cargoTests, /for crate in crates\/pricing crates\/function-host crates\/reconciler/);
    assert.match(cargoTests, /\(cd "\$crate" && cargo test --locked\) &/);
    assert.match(cargoTests, /wait "\$pid" \|\| status=1/);
    assert.match(cargoTests, /exit "\$status"/);
    const rebuild = getStep(rustJob, "Verify committed engine.wasm and host.wasm against both crates");
    assert.equal(rebuild.run, "node --test --test-concurrency=2 src/pricing/engine.test.ts src/functions/host-wasm.test.ts");
    assert.equal("continue-on-error" in rebuild, false);
    assert.equal(getStep(rustJob, "Reconciler end to end").run, "node --test scripts/reconciler-snapshot.test.ts");
    assert.ok(rustJob.services, "the reconciler end-to-end test needs the Postgres service");
    assert.ok(normalizeNeeds(jobs.gate.needs).includes("rust-wasm"));
  });

  test("rust-wasm verifies pinned cargo deny and cargo audit releases and checks every crate", () => {
    const rustJob = jobs["rust-wasm"];
    const cache = getStep(rustJob, "Cache Cargo dependencies and crate targets");
    assert.ok(isYamlObject(cache.with));
    assert.match(String(cache.with.path), /crates\/\*\/target/);
    const install = getStep(rustJob, "Install cargo-deny and cargo-audit");
    assert.equal(install.if, undefined);
    const archives = getStep(rustJob, "Cache cargo-deny and cargo-audit archives");
    const prepare = getStep(rustJob, "Prepare Rust archive directory");
    assert.equal(prepare.run, "bash .github/scripts/install-cargo-tools.sh prepare");
    assert.ok(rustJob.steps!.indexOf(prepare) < rustJob.steps!.indexOf(archives));
    assert.ok(rustJob.steps!.indexOf(archives) < rustJob.steps!.indexOf(install));
    assert.equal(archives.uses, "actions/cache@v6");
    assert.equal(archives.id, "archives");
    const verifiedHit = getStep(rustJob, "Verified Rust archive cache hit");
    assert.equal(verifiedHit.if, "steps.archives.outputs.cache-hit == 'true'");
    assert.ok(rustJob.steps!.indexOf(install) < rustJob.steps!.indexOf(verifiedHit));
    assert.ok(isYamlObject(archives.with));
    assert.equal(archives.with.key, "cargo-tools-${{ runner.os }}-${{ runner.arch }}-${{ hashFiles('.github/scripts/install-cargo-tools.sh') }}");
    assert.equal(archives.with["restore-keys"], undefined);
    assert.deepEqual(String(archives.with.path).trim().split("\n"), [
      "ci-cargo-archives/deny.tar.gz", "ci-cargo-archives/audit.tar.gz",
    ]);
    assert.deepEqual(install.env, { ARCHIVE_CACHE_HIT: "${{ steps.archives.outputs.cache-hit }}" });
    assert.equal(install.run, "bash .github/scripts/install-cargo-tools.sh");
    const download = readFileSync(join(REPO_ROOT, ".github/scripts/install-cargo-tools.sh"), "utf8");
    assert.match(download, /EmbarkStudios\/cargo-deny\/releases\/download\/0\.22\.3\/cargo-deny-0\.22\.3-x86_64-unknown-linux-musl.tar.gz/);
    assert.match(download, /rustsec\/rustsec\/releases\/download\/cargo-audit\/v0\.23\.0\/cargo-audit-x86_64-unknown-linux-musl-v0\.23\.0.tgz/);
    assert.match(download, /f035cdae94653ba549241b4ef9e442b35649e9f7f5c1ee462381571763a9ff8c  deny.tar.gz/);
    assert.match(download, /4f01c74ed84b2dffd0b1d37012a62cdf2a92c96e25bdf8eec7fcc0d4d3eb7811  audit.tar.gz/);
    assert.match(download, /--retry 3\b/);
    assert.match(download, /sha256sum -c -/);
    assert.ok(download.indexOf("sha256sum") < download.indexOf("tar -xzf"));
    const check = String(getStep(rustJob, "cargo deny and cargo audit").run);
    assert.match(check, /for crate in crates\/pricing crates\/function-host crates\/reconciler/);
    assert.match(check, /cargo deny --manifest-path "\$crate\/Cargo\.toml" --config crates\/deny\.toml --locked check/);
    assert.match(check, /cargo audit --file "\$crate\/Cargo\.lock"/);
    const deny = readFileSync(join(REPO_ROOT, "crates/deny.toml"), "utf8");
    const audited = [...check.matchAll(/--ignore (RUSTSEC-\d{4}-\d{4})/g)].map((match) => match[1]).sort();
    const denied = [...deny.matchAll(/\{ id = "(RUSTSEC-\d{4}-\d{4})", reason = "[^"]+" \}/g)].map((match) => match[1]).sort();
    assert.deepEqual(audited, denied, "cargo audit ignores exactly the advisories crates/deny.toml ignores with a reason");
    const crates = readdirSync(join(REPO_ROOT, "crates"), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => `crates/${entry.name}`);
    for (const crate of crates) assert.ok(check.includes(crate), `${crate} must be covered by cargo deny and cargo audit`);
  });

  test("test-shard-1..8 never install rustup and skip only the exact Wasm rebuild tests and the reconciler end-to-end test", () => {
    const testNames = WASM_TEST_PATHS.flatMap((path) => [...readFileSync(path, "utf8").matchAll(/^\s*test\(\s*"([^"]+)"/gm)].map((match) => match[1]));
    assert.ok(testNames.length >= 3, "expected multiple tests in src/pricing/engine.test.ts and src/functions/host-wasm.test.ts");

    for (const shardJobName of ["test-shard-1", "test-shard-2", "test-shard-3", "test-shard-4", "test-shard-5", "test-shard-6", "test-shard-7", "test-shard-8"]) {
      const shardJob = jobs[shardJobName];
      assert.ok(shardJob, `${shardJobName} must exist`);
      assert.deepEqual(normalizeNeeds(shardJob.needs), ["dedupe", "scope"]);
      const allRunText = (shardJob.steps ?? []).map((step) => String(step.run ?? "")).join("\n");
      assert.doesNotMatch(allRunText, /rustup/, `${shardJobName} must not install rustup`);

      const testStep = getStep(shardJob, "Unit and integration tests");
      assert.match(String(testStep.run), /shard="\$\{GITHUB_JOB#test-shard-\}\/8"/);
      assert.ok(isYamlObject(testStep.env));
      assert.equal(testStep.env.TEST_CONCURRENCY, "8");
      assert.equal(shardJob["runs-on"], jobs.admin["runs-on"]);
      assert.match(String(testStep.run), /--test-reporter=spec --test-reporter-destination=stdout/);
      assert.match(String(testStep.run), /--test-reporter=\.\/scripts\/lib\/test-timing-reporter\.mjs/);
      const artifact = getStep(shardJob, "Save per-file test durations");
      assert.equal(artifact["continue-on-error"], true);
      assert.equal("continue-on-error" in testStep, false);
      assert.equal("continue-on-error" in shardJob, false);
      assert.ok(isYamlObject(artifact.with));
      assert.equal(artifact.with.path, "${{ runner.temp }}/${{ github.job }}.json");
      assert.equal(artifact.with.path, testStep.env.TEST_TIMING_OUT);
      assert.equal(artifact.with.name, "timings-${{ github.job }}-${{ github.run_attempt }}");
      const skipMatch = /'--test-skip-pattern=([^']+)'/.exec(String(testStep.run));
      assert.ok(skipMatch, `${shardJobName} must pass --test-skip-pattern`);
      const skipRegex = new RegExp(skipMatch[1]);
      const skippedNames = testNames.filter((name) => skipRegex.test(name));
      assert.deepEqual(skippedNames, ["the committed engine.wasm is what the crate builds to", "the committed host.wasm is what the crate builds to"]);
      const reconcilerNames = [...readFileSync(join(REPO_ROOT, "scripts/reconciler-snapshot.test.ts"), "utf8").matchAll(/^\s*test\(\s*"([^"]+)"/gm)].map((match) => match[1]);
      assert.deepEqual(reconcilerNames.filter((name) => skipRegex.test(name)), reconcilerNames, `${shardJobName} must skip the reconciler end-to-end test, which needs cargo`);
    }
  });

  test("only history-reading shards fetch all commits and the gate needs only the merge parents", () => {
    const depth = (job: JobDef) => {
      const checkout = job.steps?.find(step => step.uses === "actions/checkout@v7");
      assert.ok(checkout && isYamlObject(checkout.with));
      return checkout.with["fetch-depth"];
    };
    assert.equal(depth(jobs.gate), 2);
    assert.equal(depth(jobs["backend-checks"]), 2);
    assert.match(String(getStep(jobs.scope, "Locate shards that read historical revisions").run), /node scripts\/test.ts --history-shards 8/);
    assert.equal(jobs.scope.outputs?.history, "${{ steps.history.outputs.jobs }}");
    assert.equal(depth(jobs["test-shard-1"]), "${{ contains(fromJSON(needs.scope.outputs.history), github.job) && '0' || '1' }}");
  });

  test("Node caches use portable, per-shard paths and exact keys on trusted runs", () => {
    const shard = jobs["test-shard-1"];
    const prepare = getStep(shard, "Prepare portable Node compile cache");
    const cache = getStep(shard, "Cache compiled Node modules for this shard");
    assert.match(String(prepare.run), /git ls-files -- ci-node-compile/);
    assert.match(String(prepare.run), /mkdir -m 700 ci-node-compile/);
    assert.match(String(prepare.run), /node --version/);
    assert.equal(cache.uses, "actions/cache@v6");
    assert.equal(cache.if, "github.event_name == 'push' || github.event.pull_request.head.repo.full_name == github.repository");
    assert.deepEqual(cache.with, {
      key: "node-compile-v1-${{ runner.os }}-${{ runner.arch }}-${{ steps.compile.outputs.node }}-${{ hashFiles('pnpm-lock.yaml') }}-${{ github.job }}",
      path: "ci-node-compile",
    });
    const step = getStep(shard, "Unit and integration tests");
    assert.ok(isYamlObject(step.env));
    assert.equal(step.env.NODE_COMPILE_CACHE, "${{ github.workspace }}/ci-node-compile");
    assert.equal(step.env.NODE_COMPILE_CACHE_PORTABLE, "1");
    const validation = shard.steps!.filter(item => item.name === "Validate Node cache contents");
    assert.equal(validation.length, 2);
    const ordered = [prepare, cache, validation[0], step, validation[1]].map(item => shard.steps!.indexOf(item));
    assert.deepEqual(ordered, ordered.toSorted((a, b) => a - b));
  });

  test("gate depends on dedupe, scope, admin, admin-browser-smoke, backend-checks, rust-wasm, pressure, and test-shard-1..8 and preserves same-tree", () => {
    assert.deepEqual(normalizeNeeds(jobs.gate.needs), [
      "dedupe",
      "scope",
      "admin",
      "admin-browser-smoke",
      "backend-checks",
      "rust-wasm",
      "pressure",
      "test-shard-1",
      "test-shard-2",
      "test-shard-3",
      "test-shard-4",
      "test-shard-5",
      "test-shard-6",
      "test-shard-7",
      "test-shard-8",
    ]);
    const sameTree = getStep(jobs.gate, "same-tree");
    assert.equal("continue-on-error" in sameTree, false, "same-tree must not set continue-on-error");
  });
});

describe("path classification and workflow graph scenarios", () => {
  const prScenarios = [
    {
      name: "admin-only",
      files: ["apps/admin/src/app/page.tsx"],
      expectedBackend: false,
    },
    {
      name: "admin files no backend test reads",
      files: ["apps/admin/src/components/x.tsx", "apps/admin/tests/unit/x.test.ts", "apps/admin/shots/a.png"],
      expectedBackend: false,
    },
    {
      name: "docs-only (scripts/lib/migration-docs.test.ts reads every docs markdown file)",
      files: ["docs/testing.md"],
      expectedBackend: true,
    },
    {
      name: "docs/edge-cases.md, which src/edge/catalogue.test.ts reads",
      files: ["docs/edge-cases.md"],
      expectedBackend: true,
    },
    {
      name: "apps/admin/src/lib/refund-form.ts, named by src/orders/refund-page-contract.test.ts",
      files: ["apps/admin/src/lib/refund-form.ts"],
      expectedBackend: true,
    },
    {
      name: "an admin settings page, which src/shop/settings-registry.test.ts lists",
      files: ["apps/admin/src/app/(admin)/settings/new-page/page.tsx"],
      expectedBackend: true,
    },
    {
      name: "an admin e2e spec, which scripts/verify/suites/suites.test.ts lists",
      files: ["apps/admin/tests/e2e/new.spec.ts"],
      expectedBackend: true,
    },
    {
      name: "the admin e2e database guard, which scripts/verify/db-lifecycle.test.ts imports",
      files: ["apps/admin/scripts/e2e-database-guard.mjs"],
      expectedBackend: true,
    },
    {
      name: "admin+docs",
      files: ["apps/admin/src/app/page.tsx", "docs/RUNBOOK.md"],
      expectedBackend: true,
    },
    {
      name: "admin package.json, outside every exempt rule",
      files: ["apps/admin/package.json"],
      expectedBackend: true,
    },
    {
      name: "src change",
      files: ["src/server.ts"],
      expectedBackend: true,
    },
    {
      name: "db change",
      files: ["db/0001_core.sql"],
      expectedBackend: true,
    },
    {
      name: "crates change",
      files: ["crates/pricing/src/lib.rs"],
      expectedBackend: true,
    },
    {
      name: "workflow change",
      files: [".github/workflows/ci.yml"],
      expectedBackend: true,
    },
    {
      name: "lockfile-only",
      files: ["pnpm-lock.yaml"],
      expectedBackend: true,
    },
    {
      name: "mixed admin and src",
      files: ["apps/admin/src/app/page.tsx", "src/server.ts"],
      expectedBackend: true,
    },
    {
      name: "apps/operator outside apps/admin",
      files: ["apps/operator/index.ts"],
      expectedBackend: true,
    },
    {
      name: "prefix lookalike apps/admin-fake",
      files: ["apps/admin-fake/foo.ts"],
      expectedBackend: true,
    },
    {
      name: "prefix lookalike docs-fake",
      files: ["docs-fake/foo.md"],
      expectedBackend: true,
    },
    {
      name: "path traversal apps/admin/../src/server.ts",
      files: ["apps/admin/../src/server.ts"],
      expectedBackend: true,
    },
    {
      name: "empty file list fails closed",
      files: [],
      expectedBackend: true,
    },
  ] as const;

  for (const scenario of prScenarios) {
    test(`pull_request scenario: ${scenario.name}`, () => {
      const sim = simulateWorkflow(workflow, {
        eventName: "pull_request",
        changedFiles: scenario.files,
      });

      assert.equal(sim.decision.backend, scenario.expectedBackend);
      assert.equal(sim.decision.adminBrowserSmoke, sim.decision.admin || sim.decision.backend);
      assert.equal(sim.results.dedupe, "skipped");
      assert.equal(sim.results.scope, "success");
      assert.equal(sim.results.admin, sim.decision.admin ? "success" : "skipped");
      assert.equal(sim.results["admin-browser-smoke"], sim.decision.adminBrowserSmoke ? "success" : "skipped");
      assert.equal(sim.results["rust-wasm"], sim.decision.rust ? "success" : "skipped");
      assert.equal(sim.results.gate, "success", sim.gateStderr);
      assert.equal(sim.gateExitStatus, 0, sim.gateStderr);
      assert.equal(sim.ranSameTree, scenario.expectedBackend && sim.decision.rust && sim.decision.admin && sim.decision.adminBrowserSmoke);

      const expectedBackendResult = scenario.expectedBackend ? "success" : "skipped";
      for (const jobName of [
        "backend-checks",
        "pressure",
        "test-shard-1",
        "test-shard-2",
        "test-shard-3",
        "test-shard-4",
        "test-shard-5",
        "test-shard-6",
        "test-shard-7",
        "test-shard-8",
      ]) {
        assert.equal(sim.results[jobName], expectedBackendResult, `${scenario.name}: ${jobName}`);
      }
      assert.equal(sim.ranShardCoverage, scenario.expectedBackend);
    });
  }

  test("only reviewed paths can omit Rust or Admin, even in a mixed PR", () => {
    for (const path of [
      "scripts/reconciler.ts", "scripts/lib/reconciler-snapshot.ts", ".github/workflows/ci.yml", "pnpm-lock.yaml",
      "db/0802_a.sql", "scripts/db-reset.sh", "scripts/lib/commerce-migrations.ts", "src/modules/installed-migrations.ts",
      "src/shop/settings.ts", "src/orders/refund.ts", "src/email/deliver.ts", "src/checkout/orders.ts", "src/money/value.ts",
      "apps/admin/src/x.wasm", "apps/admin/src/Cargo.toml", "docs/fake/.github/path.md", "unknown/file",
      "docs/../unknown.md", "docs/bad\nfile.md", "", "src/checkout/assets/a\\b.css",
    ]) {
      const flags = scopeOutputs(classifyChangedFiles(["docs/testing.md", path]));
      assert.deepEqual(flags, { run_admin: "true", run_admin_browser_smoke: "true", run_backend: "true", run_pressure: "true", run_rust: "true" }, path);
    }
    for (const path of ["crates/new/Cargo.toml", "crates/x/lib.rs", "src/functions/host-wasm.test.ts", "src/pricing/engine.test.ts", "src/reconcile/session.test.ts"]) {
      assert.equal(classifyChangedFiles([path]).rust, true, path);
    }
    for (const path of ["apps/admin/src/components/x.tsx", "src/orders/refund-page-contract.test.ts", "src/shop/settings-registry.test.ts"]) {
      assert.equal(classifyChangedFiles([path]).admin, true, path);
    }
    for (const path of ["docs/testing.md", "src/checkout/assets/checkout.css", "src/catalog/query-count.test.ts"]) {
      const sim = simulateWorkflow(workflow, { eventName: "pull_request", changedFiles: [path] });
      assert.equal(sim.results.admin, "skipped");
      assert.equal(sim.results["admin-browser-smoke"], "success");
      assert.equal(sim.results["rust-wasm"], "skipped");
      assert.equal(sim.results.pressure, "success");
      assert.equal(sim.ranShardCoverage, true);
      assert.equal(sim.ranSameTree, false);
      assert.equal(sim.gateExitStatus, 0, sim.gateStderr);
    }
    const diffError = simulateWorkflow(workflow, { eventName: "pull_request", gitDiffError: "failed" });
    assert.equal(diffError.results.admin, "success");
    assert.equal(diffError.results["admin-browser-smoke"], "success");
    assert.equal(diffError.results["rust-wasm"], "success");
    assert.equal(diffError.ranSameTree, true);
  });

  test("push event always runs full backend", () => {
    const sim = simulateWorkflow(workflow, {
      eventName: "push",
      ref: "refs/heads/main",
      changedFiles: ["docs/testing.md"],
    });
    assert.equal(sim.decision.backend, true);
    assert.equal(sim.results.scope, "success");
    assert.equal(sim.results.admin, "success");
    assert.equal(sim.results["admin-browser-smoke"], "success");
    assert.equal(sim.results["backend-checks"], "success");
    assert.equal(sim.results["rust-wasm"], "success");
    assert.equal(sim.results.pressure, "success");
    assert.equal(sim.results["test-shard-1"], "success");
    assert.equal(sim.results.gate, "success");
    assert.equal(sim.ranShardCoverage, true);
    assert.equal(sim.ranSameTree, false);
  });

  test("deduped push to m1/v1 skips scope, admin, admin-browser-smoke, backend jobs, rust-wasm, and gate", () => {
    const sim = simulateWorkflow(workflow, {
      eventName: "push",
      ref: "refs/heads/m1/v1",
      changedFiles: ["apps/admin/src/app/page.tsx"],
      dedupeSkip: true,
    });
    assert.equal(sim.results.dedupe, "success");
    for (const jobName of [
      "scope",
      "admin",
      "admin-browser-smoke",
      "backend-checks",
      "rust-wasm",
      "pressure",
      "test-shard-1",
      "test-shard-2",
      "test-shard-3",
      "test-shard-4",
      "test-shard-5",
      "test-shard-6",
      "test-shard-7",
      "test-shard-8",
      "gate",
    ]) {
      assert.equal(sim.results[jobName], "skipped", `deduped push should skip ${jobName}`);
    }
  });

  test("isBackendExemptPath and classifyChangedFiles enforce strict fail-closed boundaries", () => {
    assert.deepEqual(
      BACKEND_EXEMPT_RULES.map((rule) => rule.prefix),
      ["apps/admin/src/", "apps/admin/tests/unit/", "apps/admin/shots/"],
    );
    for (const valid of ["apps/admin/src/a.ts", "apps/admin/src/app/(admin)/orders/page.tsx", "apps/admin/tests/unit/a.test.ts", "apps/admin/shots/a.png"]) {
      assert.equal(isBackendExemptPath(valid), true, valid);
    }
    for (const invalid of [
      "",
      "/",
      "/apps/admin/src/a.ts",
      "apps/admin/src/",
      "apps/admin/src/./a.ts",
      "apps/admin/src/../../../src/a.ts",
      "apps/admin/src//a.ts",
      "apps/admin\\src\\a.ts",
      "apps/admin/src/a.ts\0",
      "apps/admin/README.md",
      "apps/admin/package.json",
      "apps/admin/FIDELITY.md.bak",
      "apps/admin/src/app/(admin)/settings/page.tsx",
      "apps/admin/src/lib/refund-form.ts",
      "apps/admin/src/lib/csp.ts",
      "apps/admin/tests/e2e/a.spec.ts",
      "docs/testing.md",
      "docs/a/b.png",
      "apps/admin-fake/src/a.ts",
      "docs-fake/a.md",
    ]) {
      assert.equal(isBackendExemptPath(invalid), false, invalid);
    }

    const empty = classifyChangedFiles(["", ""]);
    assert.equal(empty.backend, true);
    assert.deepEqual(empty.changedFiles, []);

    const diffError = decideScope({ eventName: "pull_request", gitDiffError: "git failed" });
    assert.equal(diffError.backend, true);
    assert.match(diffError.reason, /git failed/);
  });
});

describe("BACKEND_EXEMPT_RULES cover only files no backend test reads", () => {
  const scan = backendReads(REPO_ROOT);

  test("every reviewed reader still has the text it was reviewed at", () => {
    assert.deepEqual(scan.stale, []);
  });

  test("no docs/ or apps/admin path the backend jobs read falls under an exempt rule", () => {
    assert.deepEqual(exemptRuleViolations(scan.reads, BACKEND_EXEMPT_RULES), []);
  });

  test("the scan finds the reads the CIOPT1 review named", () => {
    for (const ref of ["docs", "docs/edge-cases.md", "docs/webhooks.md", "docs/RUNBOOK.md", "docs/migrations.md", "apps/admin/src/app/(admin)/settings", "apps/admin/src/lib/refund-form.ts", "apps/admin/scripts/e2e-database-guard", "apps/admin/tests/e2e"]) {
      assert.ok(scan.reads.has(ref), `expected the scan to find ${ref}`);
    }
  });

  test("no tracked file that a backend read covers is exempt", () => {
    const tracked = execFileSync("git", ["ls-files", "-z", "--", "apps/admin", "docs"], { cwd: REPO_ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    const readPrefixes = [...scan.reads.keys()];
    const wronglyExempt = tracked.filter((file) => isBackendExemptPath(file) && readPrefixes.some((ref) => file.startsWith(ref)));
    assert.deepEqual(wronglyExempt, []);
    assert.deepEqual(tracked.filter((file) => file.startsWith("docs/") && isBackendExemptPath(file)), []);
  });

  const fakeTests = [
    { name: "a URL read of an exempt component", text: 'readFileSync(new URL("../../apps/admin/src/components/nav.tsx", import.meta.url), "utf8");' },
    { name: "a join with apps and admin as two arguments", text: 'readdirSync(join(root, "apps", "admin", "shots"));' },
    { name: "a bare apps/admin directory in a variable", text: 'const ADMIN = join(root, "apps/admin");\nreadFileSync(join(ADMIN, "FIDELITY.md"));' },
    { name: "an import of an exempt admin module", text: 'import { x } from "../../apps/admin/tests/unit/helpers.ts";' },
  ];
  for (const fake of fakeTests) {
    test(`a new backend test with ${fake.name} fails the guard`, () => {
      const mutated = backendReads(REPO_ROOT, [{ file: "src/fake/reads-admin.test.ts", text: fake.text }]);
      const violations = exemptRuleViolations(mutated.reads, BACKEND_EXEMPT_RULES);
      assert.ok(violations.some((violation) => violation.includes("src/fake/reads-admin.test.ts")), violations.join("\n"));
    });
  }

  test("a comment that only says apps/admin is not a read, and a comment that names a file is", () => {
    assert.deepEqual(pathReferences("// installs apps/admin's packages\n/* the apps/admin app */\nconst x = 1;\n", true), []);
    assert.deepEqual(pathReferences("// mirrors apps/admin/src/lib/x.ts\n", true), ["apps/admin/src/lib/x.ts", "apps/admin/src/lib/x"]);
    assert.deepEqual(pathReferences('globSync(["docs/**/*.md"]);', true), ["docs"]);
  });

  test("editing a reviewed reader fails the guard until its entry is reviewed again", () => {
    const mutated = backendReads(REPO_ROOT, [{ file: "scripts/verify/safety.ts", text: 'const admin = join(root, "apps/admin");\n' }]);
    assert.ok(mutated.stale.some((line) => line.startsWith("scripts/verify/safety.ts changed")), mutated.stale.join("\n"));
  });

  test("admin code a backend file names is followed through its imports", () => {
    const mutated = backendReads(REPO_ROOT, [{ file: "src/fake/reads-admin.test.ts", text: 'import { x } from "../../apps/admin/src/lib/menu-tree.ts";' }]);
    assert.deepEqual(mutated.reads.get("apps/admin/src/lib/menu.ts"), ["apps/admin/src/lib/menu-tree.ts imports it"]);
    const violations = exemptRuleViolations(mutated.reads, BACKEND_EXEMPT_RULES);
    assert.ok(violations.some((violation) => violation.startsWith("apps/admin/src/lib/menu.ts ")), violations.join("\n"));
  });
});

describe("gate aggregation and shard coverage scripts from ci.yml", () => {
  const gateScript = String(getStep(jobs.gate, "Require all backend checks to pass").run);
  const shardCoverageScript = String(getStep(jobs.gate, "Verify shard coverage").run);

  function fullBackendNeeds(
    overrides: Record<string, { result: string; outputs?: Record<string, string> }> = {},
  ): Record<string, { result: string; outputs?: Record<string, string> }> {
    return {
      dedupe: { result: "skipped", outputs: {} },
      scope: {
        result: "success",
        outputs: { run_backend: "true", run_admin: "true", run_admin_browser_smoke: "true", run_rust: "true", run_pressure: "true" },
      },
      admin: { result: "success" },
      "admin-browser-smoke": { result: "success" },
      "backend-checks": { result: "success" },
      "rust-wasm": { result: "success" },
      pressure: { result: "success" },
      "test-shard-1": { result: "success", outputs: { shard: "1/8" } },
      "test-shard-2": { result: "success", outputs: { shard: "2/8" } },
      "test-shard-3": { result: "success", outputs: { shard: "3/8" } },
      "test-shard-4": { result: "success", outputs: { shard: "4/8" } },
      "test-shard-5": { result: "success", outputs: { shard: "5/8" } },
      "test-shard-6": { result: "success", outputs: { shard: "6/8" } },
      "test-shard-7": { result: "success", outputs: { shard: "7/8" } },
      "test-shard-8": { result: "success", outputs: { shard: "8/8" } },
      ...overrides,
    };
  }

  function skippedBackendNeeds(
    overrides: Record<string, { result: string; outputs?: Record<string, string> }> = {},
  ): Record<string, { result: string; outputs?: Record<string, string> }> {
    return {
      dedupe: { result: "skipped", outputs: {} },
      scope: {
        result: "success",
        outputs: { run_backend: "false", run_admin: "true", run_admin_browser_smoke: "true", run_rust: "false", run_pressure: "false" },
      },
      admin: { result: "success" },
      "admin-browser-smoke": { result: "success" },
      "backend-checks": { result: "skipped" },
      "rust-wasm": { result: "skipped" },
      pressure: { result: "skipped" },
      "test-shard-1": { result: "skipped", outputs: {} },
      "test-shard-2": { result: "skipped", outputs: {} },
      "test-shard-3": { result: "skipped", outputs: {} },
      "test-shard-4": { result: "skipped", outputs: {} },
      "test-shard-5": { result: "skipped", outputs: {} },
      "test-shard-6": { result: "skipped", outputs: {} },
      "test-shard-7": { result: "skipped", outputs: {} },
      "test-shard-8": { result: "skipped", outputs: {} },
      ...overrides,
    };
  }

  test("gate rejects missing, malformed or inconsistent flags and any scoped push", () => {
    assert.equal(runGateScript(gateScript, fullBackendNeeds(), "push").status, 0);
    assert.notEqual(runGateScript(gateScript, skippedBackendNeeds(), "push").status, 0);
    assert.notEqual(runGateScript(gateScript, fullBackendNeeds({ admin: { result: "skipped" } })).status, 0);
    assert.notEqual(runGateScript(gateScript, fullBackendNeeds({ "admin-browser-smoke": { result: "skipped" } })).status, 0);
    for (const key of ["run_backend", "run_admin", "run_admin_browser_smoke", "run_rust", "run_pressure"]) {
      for (const bad of ["", "maybe", "false"]) {
        const needs = fullBackendNeeds();
        needs.scope.outputs![key] = bad;
        assert.notEqual(runGateScript(gateScript, needs).status, 0, key);
      }
    }
    for (const key of ["admin", "admin-browser-smoke", "backend-checks", "rust-wasm", "test-shard-8", "pressure"]) {
      const needs = fullBackendNeeds();
      delete needs[key];
      assert.notEqual(runGateScript(gateScript, needs).status, 0, key);
    }
  });

  const failureCases = [
    {
      name: "scope failed",
      needs: skippedBackendNeeds({ scope: { result: "failure", outputs: {} } }),
    },
    {
      name: "scope produced empty backend output",
      needs: fullBackendNeeds({ scope: { result: "success", outputs: {} } }),
    },
    {
      name: "scope produced invalid backend output",
      needs: fullBackendNeeds({ scope: { result: "success", outputs: { run_backend: "maybe" } } }),
    },
    {
      name: "backend=true and admin-browser-smoke failed",
      needs: fullBackendNeeds({ "admin-browser-smoke": { result: "failure" } }),
    },
    {
      name: "backend=true and admin-browser-smoke skipped",
      needs: fullBackendNeeds({ "admin-browser-smoke": { result: "skipped" } }),
    },
    {
      name: "admin-only PR and admin-browser-smoke skipped",
      needs: skippedBackendNeeds({ "admin-browser-smoke": { result: "skipped" } }),
    },
    {
      name: "admin-only PR and admin-browser-smoke failed",
      needs: skippedBackendNeeds({ "admin-browser-smoke": { result: "failure" } }),
    },
    {
      name: "admin-only PR with run_admin_browser_smoke=false",
      needs: skippedBackendNeeds({
        scope: {
          result: "success",
          outputs: { run_backend: "false", run_admin: "true", run_admin_browser_smoke: "false", run_rust: "false", run_pressure: "false" },
        },
        "admin-browser-smoke": { result: "skipped" },
      }),
    },
    {
      name: "backend=true and rust-wasm failed",
      needs: fullBackendNeeds({ "rust-wasm": { result: "failure" } }),
    },
    {
      name: "backend=true and rust-wasm skipped",
      needs: fullBackendNeeds({ "rust-wasm": { result: "skipped" } }),
    },
    {
      name: "backend=true and pressure failed",
      needs: fullBackendNeeds({ pressure: { result: "failure" } }),
    },
    {
      name: "backend=true and pressure skipped",
      needs: fullBackendNeeds({ pressure: { result: "skipped" } }),
    },
    {
      name: "backend=true and test-shard-2 failed",
      needs: fullBackendNeeds({ "test-shard-2": { result: "failure", outputs: {} } }),
    },
    {
      name: "backend=true and backend-checks skipped",
      needs: fullBackendNeeds({ "backend-checks": { result: "skipped" } }),
    },
    {
      name: "backend=false and backend-checks failed",
      needs: skippedBackendNeeds({ "backend-checks": { result: "failure" } }),
    },
    {
      name: "backend=false and rust-wasm cancelled",
      needs: skippedBackendNeeds({ "rust-wasm": { result: "cancelled" } }),
    },
  ] as const;

  for (const failureCase of failureCases) {
    test(`gate fails closed when ${failureCase.name}`, () => {
      const outcome = runGateScript(gateScript, failureCase.needs);
      assert.notEqual(outcome.status, 0, `expected non-zero exit for: ${failureCase.name}`);
      assert.ok(outcome.stderr.trim().length > 0, "expected error message on stderr");
    });
  }

  test("Verify shard coverage jq expression extracts exactly 1/8 through 8/8", () => {
    const jqMatch = /jq -er '([^']+)'/.exec(shardCoverageScript);
    assert.ok(jqMatch, "expected jq -er expression in Verify shard coverage step");
    const output = execFileSync("jq", ["-er", jqMatch[1]], {
      input: JSON.stringify(fullBackendNeeds()),
      encoding: "utf8",
    });
    assert.deepEqual(output.trim().split("\n"), ["1/8", "2/8", "3/8", "4/8", "5/8", "6/8", "7/8", "8/8"]);
  });
});

describe("ci-scope.ts CLI with real temporary git repositories", () => {
  function runScopeCli(cwd: string, env: Record<string, string>): {
    stdout: string;
    githubOutput: string;
    stepSummary: string;
  } {
    const scratch = mkdtempSync(join(tmpdir(), "ci-scope-io-"));
    try {
      const outputFile = join(scratch, "github_output");
      const summaryFile = join(scratch, "step_summary");
      writeFileSync(outputFile, "", "utf8");
      writeFileSync(summaryFile, "", "utf8");
      const stdout = execFileSync(process.execPath, [SCOPE_SCRIPT_PATH], {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_OUTPUT: outputFile,
          GITHUB_STEP_SUMMARY: summaryFile,
          ...env,
        },
      });
      return {
        stdout,
        githubOutput: readFileSync(outputFile, "utf8"),
        stepSummary: readFileSync(summaryFile, "utf8"),
      };
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  test("migration order uses the tested PR merge base even when the event base is stale", (t) => {
    const step = getStep(jobs["backend-checks"], "Check migration numbers against the PR base");
    const root = mkdtempSync(join(tmpdir(), "ci-migration-order-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const origin = initTempGitRepo(root);
    const cli = "scripts/check-migration-order.ts";
    writeRepoFile(origin, cli, readFileSync(join(REPO_ROOT, cli), "utf8"));
    const addMigration = (name: string) => {
      writeRepoFile(origin, `db/${name}.sql`, "select 1;\n");
      gitIn(origin, ["add", "."]);
      gitIn(origin, ["commit", "-m", name]);
      return gitIn(origin, ["rev-parse", "HEAD"]);
    };
    const eventBase = addMigration("0300_first");
    const currentBase = addMigration("0500_later");
    const check = (cwd: string, head: string, base = eventBase) =>
      spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", String(step.run)], {
        cwd, encoding: "utf8",
        env: {
          PATH: `${dirname(process.execPath)}:${process.env.PATH}`,
          GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
          BASE_SHA: base, HEAD_SHA: head,
        },
      });

    for (const name of ["0510_next", "0450_mid"]) {
      gitIn(origin, ["checkout", "-b", name, eventBase]);
      const head = addMigration(name);
      gitIn(origin, ["checkout", "-b", `merge-${name}`, currentBase]);
      gitIn(origin, ["merge", "--no-ff", name, "-m", "synthetic PR merge"]);
      const cwd = join(root, name);
      gitIn(root, ["clone", "--no-local", "--depth=2", origin, cwd]);
      assert.throws(() => gitIn(cwd, ["cat-file", "-e", eventBase]));
      for (const preload of [false, true]) {
        if (preload) gitIn(cwd, ["fetch", "--depth=1", "origin", eventBase]);
        const result = check(cwd, head);
        if (name === "0510_next") {
          assert.equal(result.status, 0, result.stderr);
        } else {
          assert.equal(result.status, 1, result.stderr);
          assert.match(result.stderr, /0450_mid\.sql must be numbered above 0500_later\.sql/);
        }
      }
      assert.notEqual(check(cwd, currentBase).status, 0);
      gitIn(cwd, ["checkout", "--detach", head]);
      const direct = check(cwd, head);
      assert.equal(direct.status, 0, direct.stderr);
      assert.notEqual(check(cwd, head, "0".repeat(40)).status, 0);
    }
    assert.ok(isYamlObject(step.env));
    assert.equal(step.env.BASE_SHA, "${{ github.event.pull_request.base.sha }}");
    assert.equal(step.env.HEAD_SHA, "${{ github.event.pull_request.head.sha }}");
  });

  test("shallow depth-2 merge commit where base moved with src/ change and PR only changed apps/admin/ outputs backend=false", () => {
    const root = mkdtempSync(join(tmpdir(), "ci-scope-git-admin-"));
    try {
      const origin = initTempGitRepo(root);

      gitIn(origin, ["checkout", "-b", "pr-admin"]);
      writeRepoFile(origin, "apps/admin/src/app/page.tsx", "export default function Page() { return 'updated'; }\n");
      gitIn(origin, ["add", "."]);
      gitIn(origin, ["commit", "-m", "admin update"]);

      gitIn(origin, ["checkout", "main"]);
      writeRepoFile(origin, "src/server.ts", "export const v = 2;\n");
      gitIn(origin, ["add", "."]);
      gitIn(origin, ["commit", "-m", "base moves forward in src/"]);

      gitIn(origin, ["checkout", "-b", "pr-merge"]);
      gitIn(origin, ["merge", "--no-ff", "pr-admin", "-m", "synthetic PR merge"]);

      const cloneDir = join(root, "shallow");
      gitIn(root, ["clone", "--no-local", "--depth=2", "--branch", "pr-merge", origin, cloneDir]);

      const result = runScopeCli(cloneDir, { GITHUB_EVENT_NAME: "pull_request", BASE_SHA: "" });
      assert.equal(result.githubOutput, "run_backend=false\nrun_pressure=false\nrun_admin=true\nrun_admin_browser_smoke=true\nrun_rust=false\n");
      assert.match(result.stepSummary, /backend=false/);
      assert.match(result.stdout, /backend=false/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("shallow depth-2 merge commit where PR renames src/foo.ts to docs/foo.ts outputs backend=true", () => {
    const root = mkdtempSync(join(tmpdir(), "ci-scope-git-rename-"));
    try {
      const origin = initTempGitRepo(root);
      writeRepoFile(origin, "src/foo.ts", "export const foo = 'identical content for rename detection';\n");
      gitIn(origin, ["add", "."]);
      gitIn(origin, ["commit", "-m", "add src/foo.ts"]);

      gitIn(origin, ["checkout", "-b", "pr-rename"]);
      gitIn(origin, ["mv", "src/foo.ts", "docs/foo.ts"]);
      gitIn(origin, ["commit", "-m", "rename src/foo.ts to docs/foo.ts"]);

      gitIn(origin, ["checkout", "main"]);
      gitIn(origin, ["checkout", "-b", "pr-merge"]);
      gitIn(origin, ["merge", "--no-ff", "pr-rename", "-m", "synthetic rename merge"]);

      const cloneDir = join(root, "shallow");
      gitIn(root, ["clone", "--no-local", "--depth=2", "--branch", "pr-merge", origin, cloneDir]);

      const result = runScopeCli(cloneDir, { GITHUB_EVENT_NAME: "pull_request", BASE_SHA: "" });
      assert.equal(result.githubOutput, "run_backend=true\nrun_pressure=true\nrun_admin=true\nrun_admin_browser_smoke=true\nrun_rust=true\n");
      assert.match(result.stepSummary, /src\/foo\.ts/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("non-merge commit falls back to BASE_SHA and fails closed when BASE_SHA is unset", () => {
    const root = mkdtempSync(join(tmpdir(), "ci-scope-git-base-"));
    try {
      const origin = initTempGitRepo(root);
      const baseSha = gitIn(origin, ["rev-parse", "HEAD"]);
      writeRepoFile(origin, "docs/testing.md", "# Updated testing doc\n");
      gitIn(origin, ["add", "."]);
      gitIn(origin, ["commit", "-m", "docs update"]);

      const withBase = listPullRequestChangedFiles({ cwd: origin, baseSha });
      assert.deepEqual(withBase, { changedFiles: ["docs/testing.md"] });

      const withoutBase = listPullRequestChangedFiles({ cwd: origin });
      assert.equal(withoutBase.changedFiles, undefined);
      assert.match(withoutBase.error ?? "", /BASE_SHA is unset/);

      const cliFallback = runScopeCli(origin, { GITHUB_EVENT_NAME: "pull_request", BASE_SHA: "" });
      assert.equal(cliFallback.githubOutput, "run_backend=true\nrun_pressure=true\nrun_admin=true\nrun_admin_browser_smoke=true\nrun_rust=true\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("GITHUB_EVENT_NAME=push always outputs backend=true", () => {
    const root = mkdtempSync(join(tmpdir(), "ci-scope-git-push-"));
    try {
      const origin = initTempGitRepo(root);
      const result = runScopeCli(origin, { GITHUB_EVENT_NAME: "push", BASE_SHA: "" });
      assert.equal(result.githubOutput, "run_backend=true\nrun_pressure=true\nrun_admin=true\nrun_admin_browser_smoke=true\nrun_rust=true\n");
      assert.match(result.stepSummary, /Event push always runs all checks/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("release-gate workflows and Dependabot config", () => {
  test("dependabot updates the pnpm workspace from root directory '/' only", () => {
    const dependabot = parseYaml(readFileSync(join(REPO_ROOT, ".github/dependabot.yml"), "utf8"));
    assert.ok(Array.isArray(dependabot.updates), "dependabot.yml must define updates");
    const npm = dependabot.updates.find((entry) => isYamlObject(entry) && entry["package-ecosystem"] === "npm");
    assert.ok(isYamlObject(npm), "expected npm update entry in dependabot.yml");
    assert.equal(npm.directory, "/");
    assert.equal("directories" in npm, false, "npm ecosystem must not list workspace subdirectories separately");
  });

  test("docker.yml watches Wave I verification inputs and runs strict tour, release smoke, and doctor", () => {
    const dockerWf = parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/docker.yml"), "utf8"));
    assert.ok(isYamlObject(dockerWf.on) && isYamlObject(dockerWf.on.pull_request) && isYamlObject(dockerWf.on.push));
    const prPaths = dockerWf.on.pull_request.paths;
    const pushPaths = dockerWf.on.push.paths;
    assert.ok(Array.isArray(prPaths) && Array.isArray(pushPaths));
    assert.deepEqual(pushPaths, prPaths);
    for (const requiredPath of [
      "scripts/release-smoke.ts",
      "examples/tour.ts",
      "src/http/discovery.ts",
      "packages/cli/src/doctor.ts",
      "packages/cli/src/cli.ts",
    ]) {
      assert.ok(prPaths.includes(requiredPath), `docker.yml must watch ${requiredPath}`);
    }
    const dockerJobs = getJobs(dockerWf);
    const setupNode = (dockerJobs.compose.steps ?? []).find((step) => step.uses === "actions/setup-node@v7");
    assert.ok(setupNode && isYamlObject(setupNode.with));
    assert.equal(setupNode.with["node-version-file"], ".nvmrc");
    const tourStep = getStep(dockerJobs.compose, "Sign in with a new demo owner key and run strict checkout tour");
    const runText = String(tourStep.run);
    assert.match(runText, /node examples\/tour\.ts --strict/);
    assert.match(runText, /node scripts\/release-smoke\.ts[\s\S]*--org-id "\$ARCHWAY_ADMIN_TOKEN_ORG"[\s\S]*--admin-token "\$owner_key"[\s\S]*--with-refund[\s\S]*--json/);
    assert.match(runText, /node packages\/cli\/src\/cli\.ts doctor[\s\S]*--demo[\s\S]*--api-url http:\/\/127\.0\.0\.1:4318[\s\S]*--admin-url http:\/\/127\.0\.0\.1:3713/);
  });

  test("docker-publish.yml verifies candidate digests on native amd64 and arm64 before promoting and verifies anonymous prebuilt pulls", () => {
    const publishWf = parseYaml(readFileSync(join(REPO_ROOT, ".github/workflows/docker-publish.yml"), "utf8"));
    const publishJobs = getJobs(publishWf);
    const buildJob = publishJobs.build as unknown as Record<string, YamlValue>;
    assert.ok(buildJob, "build job must exist");
    assert.equal(buildJob["runs-on"], "${{ matrix.runner }}");
    const buildStrategy = buildJob.strategy as Record<string, YamlValue>;
    const buildMatrix = buildStrategy.matrix as Record<string, YamlValue>;
    const include = buildMatrix.include as Array<Record<string, YamlValue>>;
    assert.equal(include.length, 4);
    assert.deepEqual(
      include.map((m) => `${m.name}:${m.platform}@${m.runner}`),
      [
        "engine:linux/amd64@ubuntu-latest",
        "engine:linux/arm64@ubuntu-24.04-arm",
        "admin:linux/amd64@ubuntu-latest",
        "admin:linux/arm64@ubuntu-24.04-arm",
      ],
    );
    assert.ok(
      !(publishJobs.build.steps ?? []).some((step) => String(step.uses ?? "").startsWith("docker/setup-qemu-action")),
      "native runners must not emulate arm64 under QEMU",
    );

    const candidate = publishJobs["verify-candidate"];
    assert.ok(candidate, "verify-candidate job must exist");
    assert.deepEqual(normalizeNeeds(candidate.needs), ["build"]);
    assert.equal(candidate.if, "${{ github.repository_owner == 'Archway-AI' }}");
    assert.equal(candidate["runs-on"], "${{ matrix.runner }}");
    const candidateRaw = candidate as unknown as Record<string, YamlValue>;
    assert.deepEqual(candidateRaw.permissions, { contents: "read", packages: "read" });
    const candStrategy = candidateRaw.strategy as Record<string, YamlValue>;
    const candMatrix = candStrategy.matrix as Record<string, YamlValue>;
    const candInclude = candMatrix.include as Array<Record<string, YamlValue>>;
    assert.deepEqual(
      candInclude.map((m) => `${m.arch}:${m.platform}@${m.runner}`),
      [
        "amd64:linux/amd64@ubuntu-latest",
        "arm64:linux/arm64@ubuntu-24.04-arm",
      ],
    );
    const candOverride = getStep(candidate, "Generate credentials and candidate digest override");
    assert.match(String(candOverride.run), /engine_image="\$\{repo\}@\$\{engine_digest\}"/);
    assert.match(String(candOverride.run), /admin_image="\$\{repo\}-admin@\$\{admin_digest\}"/);
    const candPull = getStep(candidate, "Pull candidate digest images");
    assert.match(String(candPull.run), /docker compose -f docker-compose\.prebuilt\.yml -f \/tmp\/docker-compose\.candidate\.yml pull/);
    assert.match(String(candPull.run), /docker image inspect --format '\{\{\.Architecture\}\}' "\$ENGINE_CANDIDATE_IMAGE"/);
    const candProof = getStep(candidate, "Verify candidate engine health and runtime proof");
    assert.match(String(candProof.run), /http:\/\/127\.0\.0\.1:4318\/ready/);
    assert.match(String(candProof.run), /node scripts\/runtime-proof\.ts/);
    const candSmoke = getStep(candidate, "Sign in with a new demo owner key and run strict checkout tour, release smoke, and doctor");
    const candSmokeRun = String(candSmoke.run);
    assert.match(candSmokeRun, /node examples\/tour\.ts --strict --refund/);
    assert.match(candSmokeRun, /node scripts\/release-smoke\.ts[\s\S]*--with-refund[\s\S]*--json/);
    assert.match(candSmokeRun, /node packages\/cli\/src\/cli\.ts doctor[\s\S]*--demo/);
    const candStop = getStep(candidate, "Stop the stack");
    assert.equal(candStop.if, "always()");

    assert.deepEqual(normalizeNeeds(publishJobs.publish.needs), ["build", "verify-candidate"]);
    assert.equal(publishJobs.publish.outputs?.image_tag, "${{ steps.meta.outputs.version }}");
    const mergeStep = getStep(publishJobs.publish, "Create and push multi-arch manifest list");
    const mergeRun = String(mergeStep.run);
    assert.match(mergeRun, /docker buildx imagetools create/);
    assert.match(mergeRun, /\/tmp\/digests\/amd64/);
    assert.match(mergeRun, /\/tmp\/digests\/arm64/);
    assert.match(mergeRun, /docker buildx imagetools inspect --raw "\$\{repo\}@\$\{candidate\}"/);
    assert.match(mergeRun, /expected_amd64=\$\(resolve_platform_manifest_digest amd64 "\$amd64_digest"\)/);
    assert.match(mergeRun, /expected_arm64=\$\(resolve_platform_manifest_digest arm64 "\$arm64_digest"\)/);
    assert.match(mergeRun, /\[\[ "\$published_amd64" != "\$expected_amd64" \]\]/);
    assert.match(mergeRun, /\[\[ "\$published_arm64" != "\$expected_arm64" \]\]/);
    assert.match(mergeRun, /docker buildx imagetools inspect --format '\{\{\.Manifest\.Digest\}\}' "\$tag"/);
    assert.match(mergeRun, /\/tmp\/published-digests\/index/);
    assert.match(mergeRun, /\/tmp\/published-digests\/amd64/);
    assert.match(mergeRun, /\/tmp\/published-digests\/arm64/);
    const uploadPublished = (publishJobs.publish.steps ?? []).find((step) => step.uses === "actions/upload-artifact@v7");
    assert.ok(uploadPublished && isYamlObject(uploadPublished.with), "publish must upload verified published digest artifact");
    assert.equal(uploadPublished.with.name, "published-digest-${{ matrix.name }}");
    assert.equal(uploadPublished.with.path, "/tmp/published-digests/*");
    const unwrapJqMatch = /jq -er --arg arch "\$arch" --arg fallback "\$candidate" '([\s\S]+?)'/.exec(mergeRun);
    assert.ok(unwrapJqMatch, "expected candidate manifest unwrap jq expression in publish step");
    const runUnwrapJq = (arch: string, fallback: string, manifestJson: unknown) =>
      spawnSync("jq", ["-er", "--arg", "arch", arch, "--arg", "fallback", fallback, unwrapJqMatch[1]], {
        input: JSON.stringify(manifestJson),
        encoding: "utf8",
      });
    const innerAmd64 = `sha256:${"a".repeat(64)}`;
    const outerAmd64 = `sha256:${"b".repeat(64)}`;
    const attestationDigest = `sha256:${"c".repeat(64)}`;
    const unwrappedIndex = runUnwrapJq("amd64", outerAmd64, {
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [
        {
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          digest: innerAmd64,
          platform: { os: "linux", architecture: "amd64" },
        },
        {
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          digest: attestationDigest,
          platform: { os: "unknown", architecture: "unknown" },
          annotations: { "vnd.docker.reference.type": "attestation-manifest" },
        },
      ],
    });
    assert.equal(unwrappedIndex.status, 0, unwrappedIndex.stderr);
    assert.equal(unwrappedIndex.stdout.trim(), innerAmd64);
    const directManifest = runUnwrapJq("amd64", outerAmd64, {
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      config: { digest: innerAmd64 },
      layers: [],
    });
    assert.equal(directManifest.status, 0, directManifest.stderr);
    assert.equal(directManifest.stdout.trim(), outerAmd64);
    const missingArch = runUnwrapJq("arm64", outerAmd64, {
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: [
        {
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          digest: innerAmd64,
          platform: { os: "linux", architecture: "amd64" },
        },
      ],
    });
    assert.notEqual(missingArch.status, 0, "index missing target arch must fail closed");

    const verify = publishJobs["verify-prebuilt"];
    assert.ok(verify, "verify-prebuilt job must exist");
    assert.deepEqual(normalizeNeeds(verify.needs), ["publish"]);
    assert.equal(verify.if, "${{ github.repository_owner == 'Archway-AI' }}");
    assert.equal(verify["runs-on"], "${{ matrix.runner }}");
    const verifyRaw = verify as unknown as Record<string, YamlValue>;
    assert.deepEqual(verifyRaw.permissions, { contents: "read" });
    const verifyStrategy = verifyRaw.strategy as Record<string, YamlValue>;
    const verifyMatrix = verifyStrategy.matrix as Record<string, YamlValue>;
    const verifyInclude = verifyMatrix.include as Array<Record<string, YamlValue>>;
    assert.deepEqual(
      verifyInclude.map((m) => `${m.arch}:${m.platform}@${m.runner}`),
      [
        "amd64:linux/amd64@ubuntu-latest",
        "arm64:linux/arm64@ubuntu-24.04-arm",
      ],
    );
    assert.ok(
      !(verify.steps ?? []).some((step) => String(step.uses ?? "").startsWith("docker/login-action")),
      "verify-prebuilt must not log into GHCR before testing anonymous pulls",
    );
    const setupNode = (verify.steps ?? []).find((step) => step.uses === "actions/setup-node@v7");
    assert.ok(setupNode && isYamlObject(setupNode.with));
    assert.equal(setupNode.with["node-version-file"], ".nvmrc");
    const credsStep = getStep(verify, "Generate credentials for this run");
    assert.ok(isYamlObject(credsStep.env));
    assert.equal(credsStep.env.PUBLISHED_IMAGE_TAG, "${{ needs.publish.outputs.image_tag }}");
    assert.match(String(credsStep.run), /umask 077/);
    assert.match(String(credsStep.run), /COMMERCE_IMAGE_TAG=\$PUBLISHED_IMAGE_TAG/);
    const pullStep = getStep(verify, "Pull published prebuilt images anonymously");
    assert.match(String(pullStep.run), /docker logout ghcr\.io/);
    assert.match(String(pullStep.run), /docker compose -f docker-compose\.prebuilt\.yml pull/);
    assert.match(String(pullStep.run), /ghcr\.io\/archway-ai\/archway-commerce:\$COMMERCE_IMAGE_TAG/);
    assert.match(String(pullStep.run), /ghcr\.io\/archway-ai\/archway-commerce-admin:\$COMMERCE_IMAGE_TAG/);
    assert.match(String(pullStep.run), /docker image inspect --format '\{\{\.Architecture\}\}' "ghcr\.io\/archway-ai\/archway-commerce:\$COMMERCE_IMAGE_TAG"/);
    const proofStep = getStep(verify, "Verify engine health and runtime proof");
    assert.match(String(proofStep.run), /http:\/\/127\.0\.0\.1:4318\/ready/);
    assert.match(String(proofStep.run), /docker compose -f docker-compose\.prebuilt\.yml exec -T app node scripts\/runtime-proof\.ts/);
    const smokeStep = getStep(verify, "Sign in with a new demo owner key and run strict checkout tour and release smoke");
    const smokeRun = String(smokeStep.run);
    assert.match(smokeRun, /node examples\/tour\.ts --strict --refund/);
    assert.match(smokeRun, /node scripts\/release-smoke\.ts[\s\S]*--org-id "\$ARCHWAY_ADMIN_TOKEN_ORG"[\s\S]*--admin-token "\$owner_key"[\s\S]*--with-refund[\s\S]*--json/);
    assert.match(smokeRun, /node packages\/cli\/src\/cli\.ts doctor[\s\S]*--demo/);
    const stopStep = getStep(verify, "Stop the stack");
    assert.equal(stopStep.if, "always()");
    assert.equal(stopStep.run, "docker compose -f docker-compose.prebuilt.yml down -v --remove-orphans");

    const summaryJob = publishJobs["publish-summary"];
    assert.ok(summaryJob, "publish-summary job must exist");
    assert.deepEqual(normalizeNeeds(summaryJob.needs), ["publish", "verify-prebuilt"]);
    const summaryDownloads = (summaryJob.steps ?? []).filter((step) => step.uses === "actions/download-artifact@v8");
    assert.deepEqual(
      summaryDownloads.map((step) => (isYamlObject(step.with) ? step.with.name : undefined)),
      ["published-digest-engine", "published-digest-admin"],
    );
    const summaryStep = getStep(summaryJob, "Publish multi-arch digest summary");
    const summaryRun = String(summaryStep.run);
    assert.match(summaryRun, /\/tmp\/digests\/engine\/index/);
    assert.match(summaryRun, /\/tmp\/digests\/engine\/amd64/);
    assert.match(summaryRun, /\/tmp\/digests\/engine\/arm64/);
    assert.match(summaryRun, /\/tmp\/digests\/admin\/index/);
    assert.match(summaryRun, /\/tmp\/digests\/admin\/amd64/);
    assert.match(summaryRun, /\/tmp\/digests\/admin\/arm64/);
    assert.match(summaryRun, /ghcr\.io\/archway-ai\/archway-commerce:\$\{COMMERCE_IMAGE_TAG\}@\$\{engine_index\}/);
    assert.match(summaryRun, /ghcr\.io\/archway-ai\/archway-commerce-admin:\$\{COMMERCE_IMAGE_TAG\}@\$\{admin_index\}/);
    assert.match(summaryRun, /GITHUB_SHA/);
    assert.match(summaryRun, /GITHUB_STEP_SUMMARY/);
  });
});
