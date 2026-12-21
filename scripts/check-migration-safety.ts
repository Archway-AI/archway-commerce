// Checks numbered SQL migrations above the historical watermark for production lock safety:
// 1. Bounded lock_timeout (<= 10s) so DDL never queues behind long transactions and stalls traffic.
// 2. CREATE [UNIQUE] INDEX on existing tables uses CONCURRENTLY with `-- migrate: no-transaction`.
// 3. ALTER TABLE ... ADD CONSTRAINT ... CHECK / FOREIGN KEY on existing tables uses NOT VALID
//    followed by a separate VALIDATE CONSTRAINT statement.
// 4. Keep existing tables compatible with the previous release during a rolling deployment.
//    Audit older files with --expand-contract <file> or --expand-contract-all.
//
// 5. Revoke PUBLIC access to SECURITY DEFINER functions and list preorg lookups in both activation scripts.
//
// Inline exception (on the offending statement line):
//   -- guardrail-allow(migration-safety): <reason> expires=YYYY-MM-DD approved=<name>
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isNoTransaction } from "../src/db/migration-sql.ts";

export const MIGRATION_SAFETY_AFTER = 793;
export const EXPAND_CONTRACT_AFTER = 811;
export const SECURITY_DEFINER_REVOKE_AFTER = 856;
export const MAX_LOCK_TIMEOUT_MS = 10_000;

export type MigrationFinding = {
  file: string;
  line: number;
  rule: "lock-timeout" | "concurrent-index" | "not-valid-constraint" | "exception-format"
    | "security-definer-public-revoke" | "preorg-activation-parity"
    | "expand-contract-destructive-ddl" | "expand-contract-column-type"
    | "expand-contract-not-null" | "expand-contract-single-version";
  message: string;
};

const NUMBERED = /^(\d{4})_[A-Za-z0-9_-]+\.sql$/;
const ALLOW_MARKER = /--\s*guardrail-allow\(migration-safety\)\s*:\s*(.*)$/i;
const ALLOW_FIELDS = /^(?<reason>.+?)\s+expires=(?<expires>\d{4}-\d{2}-\d{2})\s+approved=(?<approved>[A-Za-z0-9._-]+)\s*$/;

function parseTimeoutMs(raw: string): number | null {
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|min)?\s*$/i.exec(raw);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = (match[2] ?? "ms").toLowerCase();
  if (unit === "ms") return value;
  if (unit === "s") return value * 1_000;
  if (unit === "min") return value * 60_000;
  return null;
}

function normalizeTable(raw: string): string {
  return raw.replace(/"/g, "").trim().toLowerCase().replace(/^base\./, "");
}

// PL/pgSQL control flow can precede the first DDL without a semicolon.
function statementStart(text: string): number {
  const first = text.search(/\S/);
  if (/^\s*(?:ALTER|CREATE|DROP|TRUNCATE|SET|DO|REVOKE)\b/i.test(text)) return first;
  const control = /\b(?:BEGIN|THEN|ELSE|LOOP)\s+(?=(?:ALTER|CREATE|DROP|TRUNCATE|SET|DO|REVOKE)\b)/i.exec(text);
  return control ? control.index + control[0].length : first;
}

// Keep line numbers aligned with annotations. DO runs during the migration.
// Stored routines stay opaque. Count only standalone literal validations in DO.
function separateComments(sql: string) {
  const executedValidations = new Set<string>();
  const comments: string[] = Array(sql.split("\n").length).fill("");
  const tokens = /(?<![\w$])(\$(?:[A-Za-z_]\w*)?\$)[\s\S]*?\1|(?<![\w$])[Ee]'(?:\\[\s\S]|''|[^'\\])*'|'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*|\/\*[\s\S]*?\*\/|;/g;

  function clean(source: string, firstLine: number, inDo = false): string {
    let result = "";
    let start = 0;
    let statement = 0;
    for (const match of source.matchAll(tokens)) {
      const [part, delimiter] = match;
      result += source.slice(start, match.index);
      start = match.index + part.length;
      const prefix = result.slice(statement);
      if (part === ";") {
        result += part;
        statement = result.length;
      } else if (part.startsWith("--") || part.startsWith("/*")) {
        const first = firstLine + lineNumberAt(source, match.index) - 1;
        part.split("\n").forEach((line, i) => { comments[first + i] += line; });
        result += part.replace(/[^\n]/g, " ");
      } else if (delimiter && /^DO(?:\s+LANGUAGE\s+(?:\w+|"[^"]+"|''))?\s*$/i.test(prefix.slice(statementStart(prefix)))) {
        const body = part.slice(delimiter.length, -delimiter.length);
        result += ";" + clean(body, firstLine + lineNumberAt(source, match.index) - 1, true) + ";";
      } else if (part.startsWith('"')) {
        result += part;
      } else if (/\bSET\s+(?:LOCAL\s+)?lock_timeout\s*(?:=|TO)\s*$/i.test(prefix)) {
        const value = delimiter ? part.slice(delimiter.length, -delimiter.length) : part.slice(part.indexOf("'") + 1, -1);
        result += "'" + value.replaceAll("'", "''") + "'";
      } else {
        if (inDo && /(?:^|\b(?:BEGIN|THEN|ELSE))\s*EXECUTE\s*$/i.test(prefix) && /^\s*;/.test(source.slice(start))) {
          const validation = /^'ALTER\s+TABLE\s+([\w.]+)\s+VALIDATE\s+CONSTRAINT\s+(\w+)'$/i.exec(part);
          if (validation) executedValidations.add(`${normalizeTable(validation[1]!)}:${validation[2]!.toLowerCase()}`);
        }
        result += "''" + part.replace(/[^\n]/g, "");
      }
    }
    return result + source.slice(start);
  }
  return { cleaned: clean(sql, 0), comments, executedValidations };
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text[i] === "\n") line++;
  }
  return line;
}

function checkInlineAllow(
  comments: readonly string[],
  startLine: number,
  endLine: number,
  todayIso: string,
  file: string,
  findings: MigrationFinding[],
  includePreviousLine = true,
): boolean {
  for (let ln = Math.max(1, includePreviousLine ? startLine - 1 : startLine); ln <= Math.min(comments.length, endLine); ln++) {
    const lineText = comments[ln - 1] ?? "";
    const marker = ALLOW_MARKER.exec(lineText);
    if (!marker) continue;
    const parsed = ALLOW_FIELDS.exec(marker[1] ?? "");
    if (!parsed?.groups?.reason?.trim()) {
      findings.push({
        file,
        line: ln,
        rule: "exception-format",
        message: "Malformed migration-safety exception; use: -- guardrail-allow(migration-safety): <reason> expires=YYYY-MM-DD approved=<name>",
      });
      return false;
    }
    if (parsed.groups.expires! < todayIso) {
      findings.push({
        file,
        line: ln,
        rule: "exception-format",
        message: `Expired migration-safety exception (expires=${parsed.groups.expires}); remove the exception or renew with approval.`,
      });
      return false;
    }
    return true;
  }
  return false;
}

type Statement = { text: string; startLine: number; endLine: number };

/** Splits cleaned SQL into semicolon-terminated statements with exact 1-based start/end line numbers. */
function splitStatements(cleaned: string): Statement[] {
  const statements: Statement[] = [];
  let start = 0;
  for (const match of cleaned.matchAll(/'(?:''|[^'])*'|"(?:""|[^"])*"|;/g)) {
    if (match[0] !== ";") continue;
    const slice = cleaned.slice(start, match.index);
    const trimmedOffset = statementStart(slice);
    if (trimmedOffset >= 0) {
      statements.push({
        text: slice.slice(trimmedOffset).trimEnd(),
        startLine: lineNumberAt(cleaned, start + trimmedOffset),
        endLine: lineNumberAt(cleaned, match.index),
      });
    }
    start = match.index + 1;
  }
  return statements;
}

// Commas inside types and default expressions do not start another ALTER action.
function splitActions(rest: string): string[] {
  const actions: string[] = [];
  let depth = 0;
  let start = 0;
  for (const match of rest.matchAll(/"(?:""|[^"])*"|[()[\],]/g)) {
    if (match[0] === "(" || match[0] === "[") depth++;
    if (match[0] === ")" || match[0] === "]") depth--;
    if (match[0] === "," && depth === 0) {
      actions.push(rest.slice(start, match.index).trim());
      start = match.index + 1;
    }
  }
  actions.push(rest.slice(start).trim());
  return actions;
}

const VOLATILE_DEFAULT = /\b(?:random|clock_timestamp|nextval|gen_random_uuid|uuid_generate_v[14]|uuidv[47]|gen_random_bytes|timeofday)\s*\(/i;
const CUTOVER = /\b(?:single[-\s]+version[-\s]+cutover|no[-\s]+mixed[-\s]+writers)\b/i;

function checkExpandContract(
  file: string,
  statements: Statement[],
  comments: string[],
  sqlLines: string[],
  todayIso: string,
  findings: MigrationFinding[],
) {
  function report(stmt: Pick<Statement, "startLine" | "endLine">, rule: MigrationFinding["rule"], message: string) {
    const previousLineEmpty = !sqlLines[stmt.startLine - 2]?.trim();
    if (!checkInlineAllow(comments, stmt.startLine, stmt.endLine, todayIso, file, findings, previousLineEmpty)) {
      findings.push({ file, line: stmt.startLine, rule, message });
    }
  }
  comments.forEach((line, i) => {
    if (CUTOVER.test(line)) {
      report({ startLine: i + 1, endLine: i + 1 }, "expand-contract-single-version",
        "Cutover requires a single writer version. Keep old and new writers compatible or drain old writers first.");
    }
  });

  // A validation counts only after the matching check was added and before it is dropped.
  const checks = new Map<string, { column: string; validated: boolean }>();
  const created = new Set<string>();
  for (const stmt of statements) {
    const text = stmt.text.replace(/'(?:''|[^'])*'/g, "''");
    // IF NOT EXISTS can leave an existing table in place.
    const create = /\bCREATE\s+(?:(?:TEMP(?:ORARY)?|UNLOGGED)\s+)?TABLE\s+(?!IF\s+NOT\s+EXISTS\b)([\w."]+)/i.exec(text);
    if (create) created.add(normalizeTable(create[1]!));
    const destructive = /^(?:DROP\s+(?:FUNCTION|(?:MATERIALIZED\s+)?VIEW|POLICY|TYPE|SCHEMA|SEQUENCE)|TRUNCATE)\b/i.exec(text);
    if (destructive) {
      report(stmt, "expand-contract-destructive-ddl", `Drain old clients before running ${destructive[0]}.`);
    }
    const drop = /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+)/i.exec(text);
    if (drop) {
      for (const target of drop[1]!.split(",")) {
        const table = normalizeTable(target.trim().split(/\s+/)[0]!);
        if (!created.delete(table) && !table.startsWith("pg_temp.")) {
          report(stmt, "expand-contract-destructive-ddl", `Drain old clients before dropping table '${table}'.`);
        }
      }
    }
    const trigger = /\bDROP\s+TRIGGER\s+(?:IF\s+EXISTS\s+)?[\w"]+\s+ON\s+([\w."]+)/i.exec(text);
    if (trigger && !created.has(normalizeTable(trigger[1]!))) {
      report(stmt, "expand-contract-single-version", `Dropping a trigger on '${trigger[1]}' can break old writers.`);
    }
    const alter = /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([\w."]+)\s+/i.exec(text);
    if (!alter) continue;
    const table = normalizeTable(alter[1]!);
    const key = (identifier: string) => `${table}:${identifier.startsWith('"') ? identifier.slice(1, -1) : identifier.toLowerCase()}`;
    for (const action of splitActions(text.slice(alter.index + alter[0].length))) {
      if (/^DISABLE\s+ROW\s+LEVEL\s+SECURITY\b/i.test(action)) {
        report(stmt, "expand-contract-destructive-ddl", `Keep row level security enabled on '${table}' to preserve tenant isolation.`);
      }
      if (created.has(table)) continue;
      const check = /^ADD\s+CONSTRAINT\s+([\w"]+)\s+CHECK\s*\(\s*("(?:[^"]|"")*"|\w+)\s+IS\s+NOT\s+NULL\s*\)\s+NOT\s+VALID$/i.exec(action);
      if (check) checks.set(key(check[1]!), { column: key(check[2]!), validated: false });
      const validate = /^VALIDATE\s+CONSTRAINT\s+([\w"]+)/i.exec(action);
      const guard = validate && checks.get(key(validate[1]!));
      if (guard) guard.validated = true;
      const remove = /^DROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?([\w"]+)/i.exec(action);
      if (remove) checks.delete(key(remove[1]!));

      if (/^(?:DROP|RENAME)\b(?!\s+CONSTRAINT\b)/i.test(action)) {
        report(stmt, "expand-contract-destructive-ddl", `Drain old clients before dropping a column or renaming a table or column on '${table}'.`);
      }
      if (/^DISABLE\s+TRIGGER\b/i.test(action)) {
        report(stmt, "expand-contract-single-version", `Disabling a trigger on '${table}' can break old writers.`);
      }
      const column = /^ALTER\s+(?:COLUMN\s+)?("(?:[^"]|"")*"|\w+)\s+([\s\S]+)/i.exec(action);
      if (column && /^DROP\s+DEFAULT\b/i.test(column[2]!)) {
        report(stmt, "expand-contract-destructive-ddl", `Drain old writers before dropping the default for '${table}.${column[1]}'.`);
      }
      if (column && /^(?:SET\s+DATA\s+)?TYPE\b/i.test(column[2]!)) {
        report(stmt, "expand-contract-column-type", `Add and backfill a new column instead of changing the type of '${table}.${column[1]}'.`);
      }
      if (column && /^SET\s+NOT\s+NULL\b/i.test(column[2]!) &&
          !Array.from(checks.values()).some(c => c.validated && c.column === key(column[1]!))) {
        report(stmt, "expand-contract-not-null", `Add CHECK (${column[1]} IS NOT NULL) NOT VALID on '${table}' and validate it before SET NOT NULL. ` +
          "If a prior release validated the CHECK, use a timed inline exception. Old writers must already supply non-null values.");
      }
      if (/^ADD\b(?!\s+(?:CONSTRAINT|CHECK)\b)/i.test(action) && /\bNOT\s+NULL\b/i.test(action) &&
          (!/\bDEFAULT\b/i.test(action) || /\bDEFAULT\s+\(*\s*NULL\b/i.test(action) || VOLATILE_DEFAULT.test(action))) {
        report(stmt, "expand-contract-not-null", `A new NOT NULL column on '${table}' needs a non-null, nonvolatile DEFAULT for old writers.`);
      }
    }
  }
}

const CREATE_FUNCTION = /^CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+("[^"]+"|[\w$]+)\s*\.\s*("[^"]+"|[\w$]+)\s*\(/i;
const REVOKE_PUBLIC = /^REVOKE\s+(?:ALL(?:\s+PRIVILEGES)?|EXECUTE)\s+ON\s+FUNCTION\s+("[^"]+"|[\w$]+)\s*\.\s*("[^"]+"|[\w$]+)\s*(?:\([\s\S]*?\)\s*)?FROM\s+PUBLIC\b/i;

function functionName(match: RegExpExecArray): string {
  return match.slice(1).map(id => id.startsWith('"') ? id.slice(1, -1) : id.toLowerCase()).join(".");
}

export function checkMigrationSql(
  file: string,
  sql: string,
  todayIso = new Date().toISOString().slice(0, 10),
  forceExpandContract = false,
  checkPublicRevoke = true,
): MigrationFinding[] {
  const findings: MigrationFinding[] = [];
  const { cleaned, comments, executedValidations } = separateComments(sql.replace(/\r\n/g, "\n"));
  const sqlLines = cleaned.split("\n");
  const hasNoTx = isNoTransaction(sql);
  const statements = splitStatements(cleaned + ";");
  const number = Number(NUMBERED.exec(basename(file))?.[1] ?? Infinity);
  if (forceExpandContract || number > EXPAND_CONTRACT_AFTER) {
    checkExpandContract(file, statements, comments, sqlLines, todayIso, findings);
  }

  // Tables created inside this same migration are empty and safe for direct indexes/constraints.
  const createdTables = new Set<string>();
  for (const stmt of statements) {
    const createTable = /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."]+)/i.exec(stmt.text);
    if (createTable?.[1]) createdTables.add(normalizeTable(createTable[1]));
  }

  // 1. Bounded lock_timeout check
  let hasValidLockTimeout = false;
  for (const stmt of statements) {
    const lockMatch = /\bSET\s+(?:LOCAL\s+)?lock_timeout\s*(?:=|TO)\s*'([^']+)'/i.exec(stmt.text);
    if (!lockMatch?.[1]) continue;
    const ms = parseTimeoutMs(lockMatch[1]);
    if (ms !== null && ms <= MAX_LOCK_TIMEOUT_MS) {
      hasValidLockTimeout = true;
    } else {
      findings.push({
        file,
        line: stmt.startLine,
        rule: "lock-timeout",
        message: `lock_timeout '${lockMatch[1]}' exceeds ${MAX_LOCK_TIMEOUT_MS}ms; use SET LOCAL lock_timeout = '5s'; (see db/0798_order_line_selling_plan.sql).`,
      });
    }
  }
  if (!hasValidLockTimeout && !checkInlineAllow(comments, 1, Math.min(comments.length, 5), todayIso, file, findings)) {
    findings.push({
      file,
      line: 1,
      rule: "lock-timeout",
      message: "Missing bounded lock_timeout (<= 10s). Add `SET LOCAL lock_timeout = '5s';` (or `SET lock_timeout = '5s';` with `-- migrate: no-transaction`, see db/0797_app_refresh_tokens.sql and db/0798_order_line_selling_plan.sql).",
    });
  }

  // Track VALIDATE CONSTRAINT targets present in the file.
  const validatedConstraints = new Set(executedValidations);
  for (const stmt of statements) {
    const val = /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([A-Za-z0-9_."]+)\s+VALIDATE\s+CONSTRAINT\s+([A-Za-z0-9_"]+)/i.exec(stmt.text);
    if (val?.[1] && val[2]) {
      validatedConstraints.add(`${normalizeTable(val[1])}:${val[2].replace(/"/g, "").toLowerCase()}`);
    }
  }

  function allowed(stmt: Statement) {
    return checkInlineAllow(comments, stmt.startLine, stmt.endLine, todayIso, file, findings, !sqlLines[stmt.startLine - 2]?.trim());
  }

  if (checkPublicRevoke) {
    const revoked = new Set<string>();
    for (const stmt of statements) {
      const match = REVOKE_PUBLIC.exec(stmt.text);
      if (match) revoked.add(functionName(match));
    }
    for (const stmt of statements) {
      const match = CREATE_FUNCTION.exec(stmt.text);
      if (!match || !/\bSECURITY\s+DEFINER\b/i.test(stmt.text)) continue;
      const name = functionName(match);
      if (!revoked.has(name) && !allowed(stmt)) {
        findings.push({
          file, line: stmt.startLine, rule: "security-definer-public-revoke",
          message: `Revoke EXECUTE on function ${name} from PUBLIC in this migration. Follow db/0849_console_store_bindings.sql and grant access in db/activation/grant_app_role.sql.`,
        });
      }
    }
  }

  // 2. Concurrent index check & 3. NOT VALID constraint check
  for (const stmt of statements) {
    const idxMatch = /\bCREATE\s+(UNIQUE\s+)?INDEX\s+(CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:[A-Za-z0-9_."]+\s+)?ON\s+(?:ONLY\s+)?([A-Za-z0-9_."]+)/i.exec(stmt.text);
    if (idxMatch?.[3]) {
      const table = normalizeTable(idxMatch[3]);
      if (!createdTables.has(table)) {
        const isConcurrent = Boolean(idxMatch[2]);
        if (!isConcurrent || !hasNoTx) {
          if (!allowed(stmt)) {
            const detail = !isConcurrent
              ? `CREATE INDEX on existing table '${table}' must use CONCURRENTLY with '-- migrate: no-transaction' (see db/0797_app_refresh_tokens.sql).`
              : `CREATE INDEX CONCURRENTLY on '${table}' requires '-- migrate: no-transaction' at the top of the migration (see db/0797_app_refresh_tokens.sql).`;
            findings.push({ file, line: stmt.startLine, rule: "concurrent-index", message: detail });
          }
        }
      }
    }

    const alterHead = /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([A-Za-z0-9_."]+)\b/i.exec(stmt.text);
    if (alterHead?.[1]) {
      const table = normalizeTable(alterHead[1]);
      if (!createdTables.has(table)) {
        const rest = stmt.text.slice(alterHead.index + alterHead[0].length);
        let matchedNamedConstraint = false;
        for (const match of rest.matchAll(/\bADD\s+CONSTRAINT\s+([A-Za-z0-9_"]+)\s+(CHECK|FOREIGN\s+KEY)\b/gi)) {
          matchedNamedConstraint = true;
          const rawName = match[1]!;
          const constraintName = rawName.replace(/"/g, "").toLowerCase();
          const afterConstraint = rest.slice(match.index! + match[0].length);
          const hasNotValid = /\bNOT\s+VALID\b/i.test(afterConstraint);
          const hasValidate = validatedConstraints.has(`${table}:${constraintName}`);
          if (!hasNotValid || !hasValidate) {
            if (!allowed(stmt)) {
              const detail = !hasNotValid
                ? `ADD CONSTRAINT ${rawName} on existing table '${table}' must include NOT VALID and a separate VALIDATE CONSTRAINT statement (see db/0799_cart_order_metafields.sql).`
                : `ADD CONSTRAINT ${rawName} ... NOT VALID on '${table}' is missing a separate VALIDATE CONSTRAINT ${rawName} statement (see db/0799_cart_order_metafields.sql).`;
              findings.push({ file, line: stmt.startLine, rule: "not-valid-constraint", message: detail });
            }
          }
        }
        if (!matchedNamedConstraint && /\bADD\s+COLUMN\b[\s\S]*\b(CHECK\s*\(|REFERENCES\s+[A-Za-z0-9_."]+)/i.test(rest)) {
          if (!allowed(stmt)) {
            findings.push({
              file,
              line: stmt.startLine,
              rule: "not-valid-constraint",
              message: `Inline CHECK/REFERENCES inside ADD COLUMN on existing table '${table}' acquires a full-table scan lock. Add the column first, then ADD CONSTRAINT ... NOT VALID and VALIDATE CONSTRAINT separately (see db/0794_checkout_experiments.sql).`,
            });
          }
        }
      }
    }
  }

  return findings;
}

function activationLists(dbDir: string) {
  const paths = ["activation/grant_app_role.sql", "activation/revoke_public_lookups.sql"];
  if (!paths.every(path => existsSync(join(dbDir, path)))) return [];
  return paths.map(path => {
    // The revoke script lists regprocedure names inside string literals.
    const sql = readFileSync(join(dbDir, path), "utf8").replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " ");
    const names = new Set(Array.from(sql.matchAll(/\b(base\.cm_preorg_\w+)\s*\(/gi), match => match[1]!.toLowerCase()));
    return { path, names };
  });
}

export function scanMigrationsDir(
  dbDir: string,
  opts: { after?: number; todayIso?: string; expandContract?: boolean } = {},
): MigrationFinding[] {
  const after = opts.after ?? MIGRATION_SAFETY_AFTER;
  const findings: MigrationFinding[] = [];
  const lists = activationLists(dbDir);
  const seen = new Set<string>();
  for (const name of readdirSync(dbDir).sort()) {
    const match = NUMBERED.exec(name);
    if (!match) continue;
    const number = Number(match[1]);
    if (number <= after && !lists.length) continue;
    const file = join("db", name);
    const sql = readFileSync(join(dbDir, name), "utf8");
    if (number > after) {
      findings.push(...checkMigrationSql(file, sql, opts.todayIso, opts.expandContract, after < 0 || number > SECURITY_DEFINER_REVOKE_AFTER));
    }
    if (!lists.length || !/cm_preorg_/i.test(sql)) continue;
    for (const stmt of splitStatements(separateComments(sql).cleaned + ";")) {
      const create = CREATE_FUNCTION.exec(stmt.text);
      if (!create) continue;
      const lookup = functionName(create);
      if (!lookup.startsWith("base.cm_preorg_") || seen.has(lookup)) continue;
      seen.add(lookup);
      for (const { path, names } of lists) {
        if (!names.has(lookup)) {
          findings.push({
            file, line: stmt.startLine, rule: "preorg-activation-parity",
            message: `Add ${lookup} to db/${path}.`,
          });
        }
      }
    }
  }
  return findings;
}

if (import.meta.main) {
  const { values, positionals: files } = parseArgs({
    allowPositionals: true,
    options: {
      all: { type: "boolean" },
      after: { type: "string" },
      "expand-contract": { type: "boolean" },
      "expand-contract-all": { type: "boolean" },
    },
  });
  const repoRoot = fileURLToPath(new URL("../", import.meta.url));
  if (values.after !== undefined && !/^\d+$/.test(values.after)) throw new Error("--after requires a migration number");
  const after = values.all || values["expand-contract-all"] ? -1 : Number(values.after ?? MIGRATION_SAFETY_AFTER);
  const expandContract = values["expand-contract"] || values["expand-contract-all"] || values.after !== undefined;
  const results = files.length
    ? files.flatMap(file => checkMigrationSql(basename(file), readFileSync(file, "utf8"), undefined, expandContract))
    : scanMigrationsDir(join(repoRoot, "db"), { after, expandContract });
  // A focused historical audit should not repeat pre-0794 lock warnings. --after=0 audits both rule sets.
  const findings = values["expand-contract-all"]
    ? results.filter(f => f.rule.startsWith("expand-contract-") || f.rule === "exception-format")
    : results;
  if (findings.length > 0) {
    for (const f of findings) {
      console.error(`${f.file}:${f.line} [${f.rule}] ${f.message}`);
    }
    console.error(`check-migration-safety: ${findings.length} violation(s)`);
    process.exitCode = 1;
  } else {
    const scope = files.length ? `${files.length} file(s)` : after < 0 ? "all migrations" : `migrations > ${String(after).padStart(4, "0")}`;
    console.log(`check-migration-safety: 0 violation(s) (checked ${scope})`);
  }
}
