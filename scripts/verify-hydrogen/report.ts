import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { extractRootFields } from "./proxy.ts";
import type { GraphqlOperationKind, GraphqlTraceEntry } from "./proxy.ts";

export type ConformanceFixtureRef = {
  file: string;
  op: string | null;
  rootFields: string[];
};

export type OperationSummary = {
  operationName: string;
  operationKind: GraphqlOperationKind;
  rootFields: string[];
  calls: number;
  failures: number;
  statuses: number[];
  steps: string[];
  matchedFixtures: string[];
  sampleErrors: string[];
  requestIds: string[];
};

export type StepOutcome = {
  title: string;
  status: "passed" | "failed" | "skipped" | "timedOut" | "interrupted" | "unknown";
  durationMs: number;
  error: string | null;
  operations: string[];
};

export type ServerLogError = {
  time: string | null;
  level: string;
  event: string | null;
  requestId: string | null;
  method: string | null;
  path: string | null;
  status: number | null;
  message: string | null;
  raw: Record<string, unknown>;
};

export type FailingOperationDetail = {
  seq: number;
  step: string;
  path: string;
  status: number;
  operationName: string;
  operationKind: GraphqlOperationKind;
  rootFields: string[];
  requestId: string | null;
  errors: string[];
  dataNull: boolean;
  matchedFixtures: string[];
  serverLogs: ServerLogError[];
};

export type NonGraphqlHttpError = {
  seq: number;
  step: string;
  method: string;
  path: string;
  status: number;
  requestId: string | null;
  error: string | null;
};

export type VerificationReport = {
  generatedAt: string;
  passed: boolean;
  hydrogen: {
    ref: string;
    commitSha: string;
    templatePath: string;
    unmodified: boolean;
    apiVersion: string;
  };
  archway: {
    url: string;
    apiVersion: string;
    managed: boolean;
  };
  steps: StepOutcome[];
  operations: OperationSummary[];
  failingOperations: FailingOperationDetail[];
  nonGraphqlErrors: NonGraphqlHttpError[];
  serverErrors: ServerLogError[];
  totals: {
    stepsPassed: number;
    stepsTotal: number;
    graphqlRequests: number;
    graphqlFailures: number;
    nonGraphqlErrors: number;
  };
};

// ---- Fixtures -------------------------------------------------------------------------------

export function loadConformanceFixtures(fixturesDir: string): ConformanceFixtureRef[] {
  const byFile = new Map<string, ConformanceFixtureRef>();
  const corpusPath = join(fixturesDir, "..", "storefront-queries.json");
  if (existsSync(corpusPath)) {
    try {
      const entries = JSON.parse(readFileSync(corpusPath, "utf8")) as Array<Record<string, unknown>>;
      for (const parsed of entries) {
        if (typeof parsed.file !== "string") continue;
        const op = typeof parsed.op === "string" && parsed.op.trim() ? parsed.op.trim() : null;
        const query = typeof parsed.query === "string" ? parsed.query : null;
        byFile.set(parsed.file, { file: parsed.file, op, rootFields: extractRootFields(query, op) });
      }
    } catch {
      // Skip unreadable query corpus.
    }
  }
  if (existsSync(fixturesDir)) {
    const files = readdirSync(fixturesDir)
      .filter((file) => file.endsWith(".json"))
      .sort();
    for (const file of files) {
      try {
        const parsed = JSON.parse(readFileSync(join(fixturesDir, file), "utf8")) as Record<string, unknown>;
        const op = typeof parsed.op === "string" && parsed.op.trim() ? parsed.op.trim() : null;
        const query = typeof parsed.query === "string" ? parsed.query : null;
        byFile.set(file, {
          file,
          op,
          rootFields: extractRootFields(query, op),
        });
      } catch {
        // Skip unreadable or non-JSON fixtures.
      }
    }
  }
  return [...byFile.values()].sort((a, b) => a.file.localeCompare(b.file));
}

export function matchConformanceFixtures(
  operationName: string | null,
  query: string | null,
  fixtures: readonly ConformanceFixtureRef[],
): string[] {
  const MAX_MATCHES = 5;
  const trimmedOp = operationName?.trim() || null;

  if (trimmedOp) {
    const exact = fixtures
      .filter((f) => f.op === trimmedOp)
      .map((f) => f.file)
      .slice(0, MAX_MATCHES);
    if (exact.length > 0) return exact;

    const lowerOp = trimmedOp.toLowerCase();
    const caseInsensitive = fixtures
      .filter((f) => f.op?.toLowerCase() === lowerOp)
      .map((f) => f.file)
      .slice(0, MAX_MATCHES);
    if (caseInsensitive.length > 0) return caseInsensitive;
  }

  const rootFields = extractRootFields(query, trimmedOp);
  if (rootFields.length === 0) return [];
  const wanted = new Set(rootFields);

  const scored: Array<{ file: string; overlap: number; extra: number }> = [];
  for (const fixture of fixtures) {
    if (fixture.rootFields.length === 0) continue;
    let overlap = 0;
    for (const field of fixture.rootFields) {
      if (wanted.has(field)) overlap++;
    }
    if (overlap > 0) {
      scored.push({
        file: fixture.file,
        overlap,
        extra: Math.abs(fixture.rootFields.length - overlap),
      });
    }
  }

  scored.sort((a, b) => b.overlap - a.overlap || a.extra - b.extra || a.file.localeCompare(b.file));
  return scored.slice(0, MAX_MATCHES).map((item) => item.file);
}

// ---- Server logs ----------------------------------------------------------------------------

function extractLogMessage(record: Record<string, unknown>): string | null {
  if (typeof record.error === "string") return record.error;
  if (record.error && typeof record.error === "object" && !Array.isArray(record.error)) {
    const errObj = record.error as Record<string, unknown>;
    if (typeof errObj.message === "string") return errObj.message;
  }
  if (typeof record.message === "string") return record.message;
  if (typeof record.event === "string") return record.event;
  return null;
}

export function parseArchwayServerLog(logText: string): ServerLogError[] {
  const errors: ServerLogError[] = [];
  for (const rawLine of logText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    const level = typeof record.level === "string" ? record.level : "unknown";
    const status = typeof record.status === "number" ? record.status : null;
    if (level !== "error" && (status === null || status < 400)) continue;

    errors.push({
      time: typeof record.time === "string" ? record.time : null,
      level,
      event: typeof record.event === "string" ? record.event : null,
      requestId: typeof record.requestId === "string" ? record.requestId : null,
      method: typeof record.method === "string" ? record.method : null,
      path: typeof record.path === "string" ? record.path : null,
      status,
      message: extractLogMessage(record),
      raw: record,
    });
  }
  return errors;
}

// ---- Playwright JSON report -----------------------------------------------------------------

const ANSI_ESCAPE = /\u001b\[[0-9;]*m/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, "");
}

function normalizeStepStatus(value: unknown, fallbackOk: boolean | undefined): StepOutcome["status"] {
  if (
    value === "passed" ||
    value === "failed" ||
    value === "skipped" ||
    value === "timedOut" ||
    value === "interrupted"
  ) {
    return value;
  }
  if (fallbackOk === true) return "passed";
  if (fallbackOk === false) return "failed";
  return "unknown";
}

function extractResultError(result: Record<string, unknown> | undefined): string | null {
  if (!result) return null;
  const singleError = result.error as Record<string, unknown> | undefined;
  if (singleError && typeof singleError.message === "string" && singleError.message.trim()) {
    return stripAnsi(singleError.message).trim();
  }
  if (Array.isArray(result.errors)) {
    const messages = result.errors
      .map((item) => {
        if (item && typeof item === "object" && typeof (item as Record<string, unknown>).message === "string") {
          return stripAnsi((item as Record<string, unknown>).message as string).trim();
        }
        return null;
      })
      .filter((msg): msg is string => Boolean(msg));
    if (messages.length > 0) return messages.join(" | ");
  }
  return null;
}

export function parsePlaywrightJsonReport(raw: unknown): StepOutcome[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const root = raw as Record<string, unknown>;
  const outcomes: StepOutcome[] = [];

  const visitSuite = (suite: unknown): void => {
    if (!suite || typeof suite !== "object" || Array.isArray(suite)) return;
    const suiteObj = suite as Record<string, unknown>;

    if (Array.isArray(suiteObj.specs)) {
      for (const spec of suiteObj.specs) {
        if (!spec || typeof spec !== "object" || Array.isArray(spec)) continue;
        const specObj = spec as Record<string, unknown>;
        const title = typeof specObj.title === "string" ? specObj.title : "unnamed step";
        const ok = typeof specObj.ok === "boolean" ? specObj.ok : undefined;
        const tests = Array.isArray(specObj.tests) ? specObj.tests : [];
        const firstTest = tests[0] as Record<string, unknown> | undefined;
        const results = Array.isArray(firstTest?.results) ? firstTest.results : [];
        const lastResult = results.at(-1) as Record<string, unknown> | undefined;

        const durationMs = typeof lastResult?.duration === "number" ? lastResult.duration : 0;
        const status = normalizeStepStatus(lastResult?.status, ok);
        const error = status === "passed" ? null : extractResultError(lastResult);

        outcomes.push({
          title,
          status,
          durationMs,
          error,
          operations: [],
        });
      }
    }

    if (Array.isArray(suiteObj.suites)) {
      for (const child of suiteObj.suites) {
        visitSuite(child);
      }
    }
  };

  if (Array.isArray(root.suites)) {
    for (const suite of root.suites) {
      visitSuite(suite);
    }
  }

  return outcomes;
}

// ---- Report building ------------------------------------------------------------------------

function isGraphqlEntry(entry: GraphqlTraceEntry): boolean {
  return entry.path.includes("/graphql") || entry.query !== null;
}

function formatGraphqlErrorItem(item: unknown): string {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    const obj = item as Record<string, unknown>;
    const msg = typeof obj.message === "string" ? obj.message : JSON.stringify(obj);
    const ext = obj.extensions && typeof obj.extensions === "object" ? (obj.extensions as Record<string, unknown>) : null;
    const code = ext && typeof ext.code === "string" ? ext.code : null;
    return code ? `[${code}] ${msg}` : msg;
  }
  return String(item);
}

function displayOperationName(entry: GraphqlTraceEntry, rootFields: readonly string[]): string {
  if (entry.operationName && entry.operationName.trim()) return entry.operationName.trim();
  if (rootFields.length > 0) return `anonymous(${rootFields.join(",")})`;
  return "anonymous";
}

function isFailingGraphqlEntry(entry: GraphqlTraceEntry): boolean {
  return (
    entry.status >= 400 ||
    entry.status === 0 ||
    entry.graphqlErrors.length > 0 ||
    entry.dataNull ||
    Boolean(entry.error)
  );
}

export function buildVerificationReport(input: {
  hydrogen: VerificationReport["hydrogen"];
  archway: VerificationReport["archway"];
  traceEntries: readonly GraphqlTraceEntry[];
  playwrightReport: unknown;
  archwayLogText: string;
  fixturesDir: string;
}): VerificationReport {
  const fixtures = loadConformanceFixtures(input.fixturesDir);
  const serverErrors = parseArchwayServerLog(input.archwayLogText);
  const serverErrorsByRequestId = new Map<string, ServerLogError[]>();
  for (const err of serverErrors) {
    if (!err.requestId) continue;
    const list = serverErrorsByRequestId.get(err.requestId) ?? [];
    list.push(err);
    serverErrorsByRequestId.set(err.requestId, list);
  }

  const steps = parsePlaywrightJsonReport(input.playwrightReport);
  const opsByStep = new Map<string, Set<string>>();
  const summaryMap = new Map<
    string,
    {
      operationName: string;
      operationKind: GraphqlOperationKind;
      rootFields: Set<string>;
      calls: number;
      failures: number;
      statuses: Set<number>;
      steps: Set<string>;
      matchedFixtures: string[];
      sampleErrors: Set<string>;
      requestIds: Set<string>;
    }
  >();

  const failingOperations: FailingOperationDetail[] = [];
  const nonGraphqlErrors: NonGraphqlHttpError[] = [];
  let graphqlRequests = 0;

  for (const entry of input.traceEntries) {
    if (!isGraphqlEntry(entry)) {
      if (entry.status >= 400 || entry.error) {
        nonGraphqlErrors.push({
          seq: entry.seq,
          step: entry.step,
          method: entry.method,
          path: entry.path,
          status: entry.status,
          requestId: entry.requestId,
          error: entry.error ?? null,
        });
      }
      continue;
    }

    graphqlRequests++;
    const rootFields = extractRootFields(entry.query, entry.operationName);
    const opName = displayOperationName(entry, rootFields);
    const matchedFixtures = matchConformanceFixtures(entry.operationName, entry.query, fixtures);
    const failing = isFailingGraphqlEntry(entry);

    const stepOps = opsByStep.get(entry.step) ?? new Set<string>();
    stepOps.add(opName);
    opsByStep.set(entry.step, stepOps);

    const key = `${entry.operationKind}:${opName}`;
    let summary = summaryMap.get(key);
    if (!summary) {
      summary = {
        operationName: opName,
        operationKind: entry.operationKind,
        rootFields: new Set<string>(),
        calls: 0,
        failures: 0,
        statuses: new Set<number>(),
        steps: new Set<string>(),
        matchedFixtures,
        sampleErrors: new Set<string>(),
        requestIds: new Set<string>(),
      };
      summaryMap.set(key, summary);
    }

    for (const field of rootFields) summary.rootFields.add(field);
    summary.calls++;
    summary.statuses.add(entry.status);
    summary.steps.add(entry.step);
    if (entry.requestId) summary.requestIds.add(entry.requestId);
    if (summary.matchedFixtures.length === 0 && matchedFixtures.length > 0) {
      summary.matchedFixtures = matchedFixtures;
    }

    if (failing) {
      summary.failures++;
      const errorMessages: string[] = [];
      for (const item of entry.graphqlErrors) errorMessages.push(formatGraphqlErrorItem(item));
      if (entry.error) errorMessages.push(entry.error);
      if (errorMessages.length === 0 && entry.status >= 400) {
        errorMessages.push(`HTTP ${entry.status}`);
      }
      if (errorMessages.length === 0 && entry.dataNull) {
        errorMessages.push("Response data is null");
      }
      for (const msg of errorMessages) summary.sampleErrors.add(msg);

      failingOperations.push({
        seq: entry.seq,
        step: entry.step,
        path: entry.path,
        status: entry.status,
        operationName: opName,
        operationKind: entry.operationKind,
        rootFields,
        requestId: entry.requestId,
        errors: errorMessages,
        dataNull: entry.dataNull,
        matchedFixtures,
        serverLogs: entry.requestId ? (serverErrorsByRequestId.get(entry.requestId) ?? []) : [],
      });
    }
  }

  for (const step of steps) {
    const direct = opsByStep.get(step.title);
    step.operations = direct ? [...direct] : [];
  }

  const operations: OperationSummary[] = [...summaryMap.values()]
    .map((s) => ({
      operationName: s.operationName,
      operationKind: s.operationKind,
      rootFields: [...s.rootFields],
      calls: s.calls,
      failures: s.failures,
      statuses: [...s.statuses].sort((a, b) => a - b),
      steps: [...s.steps],
      matchedFixtures: s.matchedFixtures,
      sampleErrors: [...s.sampleErrors].slice(0, 5),
      requestIds: [...s.requestIds].slice(0, 10),
    }))
    .sort((a, b) => b.failures - a.failures || a.operationName.localeCompare(b.operationName));

  const stepsPassed = steps.filter((s) => s.status === "passed").length;
  const passed = steps.length > 0 && stepsPassed === steps.length && failingOperations.length === 0;

  return {
    generatedAt: new Date().toISOString(),
    passed,
    hydrogen: input.hydrogen,
    archway: input.archway,
    steps,
    operations,
    failingOperations,
    nonGraphqlErrors,
    serverErrors,
    totals: {
      stepsPassed,
      stepsTotal: steps.length,
      graphqlRequests,
      graphqlFailures: failingOperations.length,
      nonGraphqlErrors: nonGraphqlErrors.length,
    },
  };
}

// ---- Markdown formatting --------------------------------------------------------------------

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function truncate(text: string, maxLen = 180): string {
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 3)}...`;
}

export function formatReportMarkdown(report: VerificationReport): string {
  const lines: string[] = [];
  const verdict = report.passed ? "PASS" : "FAIL";

  lines.push(`# Hydrogen E2E Verification Report (${verdict})`);
  lines.push("");
  lines.push("## Environment");
  lines.push("");
  lines.push(`- **Hydrogen ref:** \`${report.hydrogen.ref}\``);
  lines.push(`- **Hydrogen commit SHA:** \`${report.hydrogen.commitSha}\``);
  lines.push(`- **Template path:** \`${report.hydrogen.templatePath}\``);
  lines.push(`- **Hydrogen unmodified:** ${report.hydrogen.unmodified ? "yes" : "no"}`);
  lines.push(`- **Storefront API version:** \`${report.hydrogen.apiVersion}\` (Archway: \`${report.archway.apiVersion}\`)`);
  lines.push(`- **Archway URL:** \`${report.archway.url}\``);
  lines.push(
    `- **Summary:** ${report.totals.stepsPassed}/${report.totals.stepsTotal} steps passed, ` +
      `${report.totals.graphqlRequests} GraphQL calls, ${report.totals.graphqlFailures} GraphQL failures, ` +
      `${report.totals.nonGraphqlErrors} non-GraphQL HTTP errors`,
  );
  lines.push("");

  lines.push("## Steps");
  lines.push("");
  if (report.steps.length === 0) {
    lines.push("No Playwright test results were recorded.");
  } else {
    lines.push("| Step | Status | Duration (ms) | GraphQL Operations | Error |");
    lines.push("| --- | --- | ---: | --- | --- |");
    for (const step of report.steps) {
      const ops = step.operations.length > 0 ? step.operations.map((op) => `\`${op}\``).join(", ") : "-";
      const err = step.error ? escapeCell(truncate(step.error, 140)) : "-";
      lines.push(`| ${escapeCell(step.title)} | ${step.status} | ${Math.round(step.durationMs)} | ${ops} | ${err} |`);
    }
  }
  lines.push("");

  lines.push("## GraphQL Operations Observed");
  lines.push("");
  if (report.operations.length === 0) {
    lines.push("No GraphQL operations were captured by the proxy.");
  } else {
    lines.push("| Operation | Kind | Calls | Failures | Statuses | Matched Fixtures |");
    lines.push("| --- | --- | ---: | ---: | --- | --- |");
    for (const op of report.operations) {
      const statuses = op.statuses.join(", ");
      const fixtures =
        op.matchedFixtures.length > 0 ? op.matchedFixtures.map((f) => `\`${f}\``).join(", ") : "-";
      lines.push(
        `| \`${escapeCell(op.operationName)}\` | ${op.operationKind} | ${op.calls} | ${op.failures} | ${statuses} | ${fixtures} |`,
      );
    }
  }
  lines.push("");

  if (report.failingOperations.length > 0) {
    lines.push("## Failing GraphQL Operations");
    lines.push("");
    for (const fail of report.failingOperations) {
      lines.push(`### #${fail.seq} \`${fail.operationName}\` (${fail.operationKind}) in \`${fail.step}\``);
      lines.push("");
      lines.push(`- **HTTP status:** ${fail.status} (\`${fail.path}\`)`);
      lines.push(`- **data is null:** ${fail.dataNull ? "yes" : "no"}`);
      lines.push(`- **Request ID:** ${fail.requestId ? `\`${fail.requestId}\`` : "none"}`);
      if (fail.rootFields.length > 0) {
        lines.push(`- **Root fields:** ${fail.rootFields.map((f) => `\`${f}\``).join(", ")}`);
      }
      lines.push(
        `- **Matched conformance fixtures:** ${
          fail.matchedFixtures.length > 0
            ? fail.matchedFixtures.map((f) => `\`conformance/fixtures/${f}\``).join(", ")
            : "none"
        }`,
      );
      if (fail.errors.length > 0) {
        lines.push("- **Errors:**");
        for (const err of fail.errors) {
          lines.push(`  - ${truncate(err, 300)}`);
        }
      }
      if (fail.serverLogs.length > 0) {
        lines.push("- **Correlated Archway server logs:**");
        for (const logEntry of fail.serverLogs) {
          const detail = [
            logEntry.level,
            logEntry.event ?? "",
            logEntry.status !== null ? `status=${logEntry.status}` : "",
            logEntry.message ?? "",
          ]
            .filter(Boolean)
            .join(" ");
          lines.push(`  - ${truncate(detail, 300)}`);
        }
      }
      lines.push("");
    }
  }

  if (report.nonGraphqlErrors.length > 0) {
    lines.push("## Non-GraphQL HTTP Errors");
    lines.push("");
    lines.push("| Seq | Step | Method | Path | Status | Request ID | Error |");
    lines.push("| ---: | --- | --- | --- | ---: | --- | --- |");
    for (const err of report.nonGraphqlErrors) {
      lines.push(
        `| ${err.seq} | ${escapeCell(err.step)} | ${err.method} | \`${escapeCell(err.path)}\` | ${err.status} | ${
          err.requestId ? `\`${err.requestId}\`` : "-"
        } | ${err.error ? escapeCell(truncate(err.error, 140)) : "-"} |`,
      );
    }
    lines.push("");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}
