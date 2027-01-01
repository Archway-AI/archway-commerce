import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, mock, test } from "node:test";
import { compare, count, lower, rises, run, scan, sqlArithmetic } from "./check-money-arithmetic.ts";
import type { Finding } from "./check-money-arithmetic.ts";

// A small project with one line per case. A case named `flag*` must be found; `pass*` must not.
const SOURCE = `
declare function sql(strings: TemplateStringsArray, ...values: unknown[]): string;
declare const orders: { capturedMinor: string; exchangePaidMinor: string; refundedMinor: string; version: string };
declare const db: { query(text: string, values?: unknown[]): void };
type Row = { legacyId: bigint; amountMinor: bigint; totalMinor: string; total_minor: string; quantity: number; name: string; priceMinor: number };
export function cases(a: bigint, b: bigint, row: Row, minor: number, count: number, amount: bigint) {
  const flagBigint = a + b;
  const flagBigintCompound = (() => { let x = 0n; x += a; return x; })();
  const flagNumberOfBigint = Number(row.amountMinor) / 100;
  const flagNumberOfColumn = Number(row.totalMinor) * 2;
  const flagRoundOfNumber = Math.round(Number(row.total_minor)) - 1;
  const flagMinorName = minor / 100;
  const flagCamelName = row.priceMinor * row.quantity;
  const passCount = count + 1;
  const passQuantity = row.quantity * 2;
  const flagToNumberAlone = Number(row.amountMinor);
  const flagToNumberField = { unit_amount: parseInt(row.totalMinor, 10) };
  const passToNumberOfQuantity = Number(row.quantity);
  const passToNumberOfId = Number(row.legacyId);
  const flagScale = 10 ** row.quantity;
  const passConcat = "total: " + row.amountMinor;
  const passConcatName = row.name + minor;
  const flagSqlCamel = sql\`\${orders.capturedMinor} + \${amount}\`;
  const flagSqlExchange = sql\`case when \${orders.refundedMinor} >= \${orders.capturedMinor} + \${row.amountMinor} then 'refunded' end\`;
  const flagSqlSnake = sql\`select coalesce(sum(r.amount_minor), 0) - \${minor} from r\`;
  const flagNegateBigint = -a;
  const flagNegateField = -row.amountMinor;
  const flagNegateParen = -(row.amountMinor);
  const passNegateLiteral = -1n;
  const passNegateCount = -count;
  const passNegateNumber = -minor;
  const flagSqlNegate = sql\`select -\${orders.refundedMinor} from o\`;
  const flagSqlTimesMinusOne = sql\`select \${orders.capturedMinor} * -1 from o\`;
  const passSqlNegateLiteral = sql\`select -1 from o where a_minor > -1\`;
  const passSqlVersion = sql\`\${orders.version} + 1\`;
  const passSqlStar = sql\`select count(*), t.* from t where a_minor > 0 -- a - b_minor\`;
  db.query("update o set paid_minor = paid_minor + $1 where id = $2", [1, 2]);
  const passLiteralMath = 60 * 1000;
  const flagScaleLiteral = 10 ** 2;
  const passTemplateConcat = \`id-\` + amount;
  const flagCastString = ("1" as unknown as bigint) + a;
  const flagToNumberMinorName = Number(minor);
  return [flagBigint, flagBigintCompound, flagNumberOfBigint, flagNumberOfColumn, flagRoundOfNumber, flagMinorName, flagCamelName, passCount,
    passQuantity, flagToNumberAlone, flagToNumberField, passToNumberOfQuantity, passToNumberOfId, flagScale, passConcat, passConcatName, flagSqlCamel, flagSqlExchange, flagSqlSnake, passSqlVersion, passSqlStar, flagNegateBigint, flagNegateField, flagNegateParen, passNegateLiteral, passNegateCount, passNegateNumber, flagSqlNegate, flagSqlTimesMinusOne, passSqlNegateLiteral, passLiteralMath, flagScaleLiteral, passTemplateConcat, flagCastString, flagToNumberMinorName];
}
`;

let root = "";
let findings: Finding[] = [];

before(() => {
  root = mkdtempSync(join(tmpdir(), "money-arithmetic-"));
  mkdirSync(join(root, "src/money"), { recursive: true });
  mkdirSync(join(root, "db"));
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2022", module: "nodenext", strict: true, noEmit: true, types: [] }, include: ["src"] }));
  writeFileSync(join(root, "src/cases.ts"), SOURCE);
  writeFileSync(join(root, "src/cases.test.ts"), "export const t = 1n + 2n;\n");
  writeFileSync(join(root, "src/money/ok.ts"), "export const ok = (a: bigint, b: bigint) => a + b;\n");
  writeFileSync(join(root, "db/0001_old.sql"), "ALTER TABLE o ADD CHECK (total_minor = subtotal_minor - discount_minor);\n");
  writeFileSync(join(root, "db/0002_new.sql"), "-- a new migration\nALTER TABLE o ADD CHECK (total_minor = subtotal_minor - discount_minor);\n");
  writeFileSync(join(root, "db/0003_order_ledger.sql"), "ALTER TABLE l ADD CHECK (amount_minor - tax_minor >= 0);\n");
  findings = scan(root, { tsconfig: "tsconfig.json", dbAfter: "0001_old.sql" });
});
after(() => rmSync(root, { recursive: true, force: true }));

const flagged = (needle: string) => findings.filter((f) => f.snippet.includes(needle));

describe("check-money-arithmetic: what it finds", () => {
  test("bigint arithmetic, by the type checker", () => {
    assert.deepEqual(flagged("a + b").map((f) => f.rule), ["bigint"]);
    assert.deepEqual(flagged("x += a").map((f) => f.rule), ["bigint"]);
  });

  test("amounts converted to numbers, and numbers named as minor units (the first blind spot)", () => {
    for (const needle of ["Number(row.amountMinor) / 100", "Number(row.totalMinor) * 2", "Math.round(Number(row.total_minor)) - 1", "minor / 100", "row.priceMinor * row.quantity"]) {
      assert.deepEqual(flagged(needle).map((f) => f.rule), ["number-amount"], needle);
    }
  });

  test("an amount converted to a number on its own (kept for arithmetic later), and a power of ten that scales by hand", () => {
    assert.deepEqual(flagged("Number(row.amountMinor)").map((f) => [f.rule, f.snippet]), [["number-amount", "Number(row.amountMinor) / 100"], ["to-number", "Number(row.amountMinor)"]]);
    assert.deepEqual(flagged("parseInt(row.totalMinor, 10)").map((f) => f.rule), ["to-number"]);
    assert.deepEqual(flagged("Number(row.quantity)"), []);
    assert.deepEqual(flagged("Number(row.legacyId)"), [], "a bigint id is not an amount");
    assert.deepEqual(flagged("10 ** row.quantity").map((f) => f.rule), ["scale"]);
    assert.deepEqual(flagged("Number(row.totalMinor)").map((f) => f.rule), ["number-amount"], "a conversion inside flagged arithmetic counts once");
    assert.deepEqual(flagged("Number(row.total_minor)").map((f) => f.rule), ["number-amount"], "also through Math.round");
  });

  test("SQL arithmetic next to camelCase fooMinor names and interpolated amounts (the second blind spot), and _minor columns", () => {
    assert.deepEqual(flagged("${orders.capturedMinor} + ${amount}").map((f) => f.rule), ["sql"]);
    assert.deepEqual(flagged("${orders.capturedMinor} + ${row.amountMinor}").map((f) => f.rule), ["sql"], "the shape of returns/exchange.ts:103 on lane/mq7f2");
    assert.equal(flagged("coalesce(sum(r.amount_minor), 0) - ${minor}").length, 1);
    assert.equal(flagged("paid_minor + $1").length, 1, "a string given to .query()");
  });

  test("leaves alone: counts, quantities, string concatenation, versions, select *, comments, tests and src/money/", () => {
    for (const needle of ["count + 1", "row.quantity * 2", '"total: " + row.amountMinor', "row.name + minor", "${orders.version} + 1", "count(*)", "b_minor"]) {
      assert.deepEqual(flagged(needle), [], needle);
    }
    assert.deepEqual(findings.filter((f) => !f.file.startsWith("src/cases.ts") && !f.file.startsWith("db/")), []);
  });

  test("migrations after the baseline's last one are checked, except ledger SQL", () => {
    assert.deepEqual(findings.filter((f) => f.file.startsWith("db/")).map((f) => [f.file, f.line, f.snippet]), [["db/0002_new.sql", 2, "subtotal_minor - discount_minor"]]);
  });

  test("unary minus on an amount is a negate finding, in TypeScript and in SQL; a literal or a count is not", () => {
    assert.deepEqual(flagged("-a").filter((f) => f.rule === "negate").map((f) => f.snippet), ["-a"]);
    assert.deepEqual(flagged("-row.amountMinor").map((f) => f.rule), ["negate"]);
    assert.deepEqual(flagged("-(row.amountMinor)").map((f) => f.rule), ["negate"], "in parentheses");
    assert.deepEqual(flagged("-1n"), [], "a constant is not a money value");
    assert.deepEqual(flagged("-count"), []);
    assert.deepEqual(flagged("-minor"), [], "a number named as minor units is the number-amount rule's, and unary minus on it is not listed");
    assert.deepEqual(flagged("-${orders.refundedMinor}").map((f) => f.rule), ["negate"]);
    assert.deepEqual(flagged("${orders.capturedMinor} * -1").map((f) => f.rule), ["negate"]);
    assert.deepEqual(flagged("a_minor > -1"), []);
  });

  test("cases decided without the type checker are judged as before", () => {
    assert.deepEqual(flagged("60 * 1000"), [], "numeric literals on both sides");
    assert.deepEqual(flagged("10 ** 2").map((f) => f.rule), ["scale"], "a power of ten stays listed even between literals");
    assert.deepEqual(flagged("`id-` + amount"), [], "a template literal operand is concatenation");
    assert.deepEqual(flagged('("1" as unknown as bigint) + a').map((f) => f.rule), ["bigint"], "a cast string literal is judged by its type");
    assert.deepEqual(flagged("Number(minor)").map((f) => f.rule), ["to-number"], "a minor-unit name converted to a number");
  });

  test("finds nothing else in the cases file", () => {
    assert.equal(findings.filter((f) => f.file === "src/cases.ts").length, 22, "thirteen in TypeScript, four in SQL, three negations in TypeScript and two in SQL");
  });
});

describe("check-money-arithmetic: the ratchet", () => {
  test("passes on the baseline, fails on one more occurrence, and names the shrinking ones", () => {
    const baseline = count(findings);
    assert.deepEqual(compare(baseline, findings), { added: [], lowered: [] });
    const extra: Finding = { ...findings[0], line: 999 };
    assert.deepEqual(compare(baseline, [...findings, extra]).added.map((f) => f.snippet), [findings[0].snippet, findings[0].snippet]);
    const fewer = findings.slice(1);
    assert.deepEqual(compare(baseline, fewer).lowered.map((l) => [l.was, l.now]), [[1, 0]]);
  });

  test("--update only lowers: a new finding is never added to the baseline", () => {
    const baseline = count(findings.slice(1));
    const lowered = lower(baseline, [findings[0], ...findings.slice(2)]);
    assert.equal(Object.values(lowered).flatMap((k) => Object.values(k)).reduce((s, n) => s + n, 0), findings.length - 2);
    assert.ok(!JSON.stringify(lowered).includes(JSON.stringify(findings[0].snippet).slice(1, -1)) || findings[0].snippet === findings[1].snippet);
  });

  test("rises: a rename keeps every file's count per rule; more arithmetic in a file is a rise", () => {
    const baseline = count(findings);
    const renamed = findings.map((f, i) => (i === 0 ? { ...f, snippet: `${f.snippet} renamed` } : f));
    assert.deepEqual(compare(baseline, renamed).added.length, 1, "the plain check sees the rename as one added");
    assert.deepEqual(rises(baseline, renamed), [], "but no file's count per rule rose");
    const more: Finding = { ...findings[0], line: 999, snippet: "x - y" };
    assert.deepEqual(rises(baseline, [...findings, more]).map((r) => [r.file, r.rule, r.now - r.was]), [[findings[0].file, findings[0].rule, 1]]);
  });

  test("sqlArithmetic on its own: unary minus, casts and CASE expressions", () => {
    assert.deepEqual(sqlArithmetic("select -amount_minor from t").map((h) => [h.rule, h.text]), [["negate", "-amount_minor"]]);
    assert.deepEqual(sqlArithmetic("select x_minor * -1 from t").map((h) => [h.rule, h.text]), [["negate", "x_minor * -1"]]);
    assert.deepEqual(sqlArithmetic("select -1 * x_minor from t").map((h) => [h.rule, h.text]), [["negate", "-1 * x_minor"]]);
    assert.deepEqual(sqlArithmetic("select x_minor * -2, (-y_minor), a_minor - -b_minor from t").map((h) => [h.rule, h.text]),
      [["sql", "x_minor * -2"], ["negate", "-y_minor"], ["sql", "a_minor - -b_minor"], ["negate", "-b_minor"]]);
    assert.deepEqual(sqlArithmetic("select -1, count(*) from t where c_minor >= -1 and d_minor - e_minor > 0").map((h) => h.text), ["d_minor - e_minor"]);
    assert.deepEqual(sqlArithmetic("select x_minor::bigint * 2 from t").map((h) => h.text), ["x_minor::bigint * 2"]);
    assert.deepEqual(sqlArithmetic("case when a then b_minor else 0 end + 1").map((h) => h.text), ["case when a then b_minor else 0 end + 1"]);
    assert.deepEqual(sqlArithmetic("select 'a - b_minor' || c from t").map((h) => h.text), []);
  });
});

// The command line on a throwaway project: --init must never be the way to admit new money arithmetic.
describe("check-money-arithmetic: --init on a project with a baseline", () => {
  let proj = "";
  const baselinePath = () => join(proj, "scripts/money-arithmetic-baseline.json");
  const call = (...argv: string[]) => {
    const err = mock.method(console, "error", () => {});
    const log = mock.method(console, "log", () => {});
    try {
      const code = run(proj, argv);
      return { code, err: err.mock.calls.map((c) => c.arguments.join(" ")).join("\n") };
    } finally {
      err.mock.restore();
      log.mock.restore();
    }
  };
  const SUM = "export const sum = (a: bigint, b: bigint) => a + b;\n";
  const EDIT = (op: string) => `declare function sql(strings: TemplateStringsArray, ...values: unknown[]): string;
declare const orders: { capturedMinor: string };
export const bump = (amount: bigint) => sql\`\${orders.capturedMinor} ${op} \${amount}\`;
`;
  const NEW_MIGRATION = "ALTER TABLE o ADD COLUMN net_minor bigint GENERATED ALWAYS AS (total_minor - discount_minor) STORED;\n";

  before(() => {
    proj = mkdtempSync(join(tmpdir(), "money-arithmetic-cli-"));
    mkdirSync(join(proj, "src/money"), { recursive: true });
    mkdirSync(join(proj, "db"));
    mkdirSync(join(proj, "scripts"));
    writeFileSync(join(proj, "tsconfig.ci.json"), JSON.stringify({ compilerOptions: { target: "es2022", module: "nodenext", strict: true, noEmit: true, types: [] }, include: ["src"] }));
    writeFileSync(join(proj, "tsconfig.money.json"), JSON.stringify({ extends: "./tsconfig.ci.json" }));
    writeFileSync(join(proj, "src/sum.ts"), SUM);
    writeFileSync(join(proj, "src/edit.ts"), EDIT("+"));
    writeFileSync(join(proj, "src/other.ts"), "export const diff = (a: bigint, b: bigint) => a - b;\n");
    writeFileSync(join(proj, "db/0001_old.sql"), "CREATE TABLE o (total_minor bigint, discount_minor bigint);\n");
    assert.equal(call("--init").code, 0, "the first --init has no baseline to hold to");
  });
  after(() => rmSync(proj, { recursive: true, force: true }));

  test("a new migration with money arithmetic: the plain check fails, --init is refused and names the file, --init --force moves dbAfter", () => {
    writeFileSync(join(proj, "db/0002_net.sql"), NEW_MIGRATION);
    const before = readFileSync(baselinePath(), "utf8");
    assert.equal(call().code, 1, "the plain check sees it");
    const init = call("--init");
    assert.equal(init.code, 1, "--init must not admit it");
    assert.match(init.err, /db\/0002_net\.sql/);
    assert.equal(readFileSync(baselinePath(), "utf8"), before, "a refused --init writes nothing, and dbAfter stays where it was");
    assert.equal(call().code, 1, "still failing after the refused --init");
    assert.equal(call("--init", "--force").code, 0);
    assert.equal(JSON.parse(readFileSync(baselinePath(), "utf8")).dbAfter, "0002_net.sql");
    assert.equal(call().code, 0);
  });

  test("--init keeps dbAfter when it is allowed to write", () => {
    writeFileSync(join(proj, "db/0003_plain.sql"), "ALTER TABLE o ADD COLUMN note text;\n");
    assert.equal(call("--init").code, 0);
    assert.equal(JSON.parse(readFileSync(baselinePath(), "utf8")).dbAfter, "0002_net.sql", "only --force moves dbAfter");
  });

  test("a one-for-one replacement (the sign flip in edit-balance.ts) is refused, and both snippets are printed", () => {
    writeFileSync(join(proj, "src/edit.ts"), EDIT("-"));
    assert.equal(call().code, 1);
    const init = call("--init");
    assert.equal(init.code, 1, "the file's count per rule did not change, but its arithmetic did");
    assert.match(init.err, /added .*src\/edit\.ts:3 .*capturedMinor\} - \$\{amount\}/);
    assert.match(init.err, /removed .*src\/edit\.ts .*capturedMinor\} \+ \$\{amount\}/);
    writeFileSync(join(proj, "src/edit.ts"), EDIT("+"));
    assert.equal(call().code, 0);
  });

  test("a flip in one file cannot hide behind a removal of the same snippet in another", () => {
    writeFileSync(join(proj, "src/sum.ts"), "export const sum = (a: bigint, b: bigint) => a - b;\n");
    writeFileSync(join(proj, "src/other.ts"), "export const diff = (a: bigint, b: bigint) => a;\n");
    const init = call("--init");
    assert.equal(init.code, 1, "no snippet and no file's count rose overall, yet sum.ts now subtracts");
    assert.match(init.err, /added .*src\/sum\.ts/);
    writeFileSync(join(proj, "src/sum.ts"), SUM);
    writeFileSync(join(proj, "src/other.ts"), "export const diff = (a: bigint, b: bigint) => a - b;\n");
    assert.equal(call().code, 0);
  });

  test("a removal alone is accepted by a plain --init, and lowers the baseline", () => {
    writeFileSync(join(proj, "src/other.ts"), "export const diff = (a: bigint, b: bigint) => a;\n");
    assert.equal(call().code, 1, "the plain check asks for the baseline to be lowered");
    assert.equal(call("--init").code, 0);
    assert.equal(call().code, 0);
  });

  test("moving a file keeps its arithmetic but raises another file's count: that takes --force too", () => {
    renameSync(join(proj, "src/sum.ts"), join(proj, "src/total.ts"));
    assert.equal(call("--init").code, 1, "the per-file count rose in total.ts; moving a file takes --force");
    assert.equal(call("--init", "--force").code, 0);
    assert.equal(call().code, 0);
  });
});

// The cache: used only when every input is byte for byte the same, and never written from a scan that may have raced an edit.
describe("check-money-arithmetic: the cache", () => {
  let proj = "";
  const cachePath = () => join(proj, "node_modules/.cache/archway-money-arithmetic.json");
  const call = (...argv: string[]) => {
    const err = mock.method(console, "error", () => {});
    const log = mock.method(console, "log", () => {});
    try {
      return run(proj, argv);
    } finally {
      err.mock.restore();
      log.mock.restore();
    }
  };
  /** Dates every file a minute back, as if the last edit were long before the scan. */
  const age = () => {
    const past = new Date(Date.now() - 60_000);
    for (const rel of readdirSync(proj, { recursive: true, encoding: "utf8" })) utimesSync(join(proj, rel), past, past);
  };
  const tamper = () => {
    const entry = JSON.parse(readFileSync(cachePath(), "utf8"));
    entry.findings.push({ file: "src/sum.ts", line: 1, rule: "bigint", snippet: "only in the cache" });
    writeFileSync(cachePath(), JSON.stringify(entry));
  };

  before(() => {
    proj = mkdtempSync(join(tmpdir(), "money-arithmetic-cache-"));
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "lib"));
    mkdirSync(join(proj, "db"));
    mkdirSync(join(proj, "scripts"));
    writeFileSync(join(proj, "tsconfig.ci.json"), JSON.stringify({
      compilerOptions: { target: "es2022", module: "nodenext", strict: true, noEmit: true, allowImportingTsExtensions: true, types: [] }, include: ["src"],
    }));
    writeFileSync(join(proj, "tsconfig.money.json"), JSON.stringify({ extends: "./tsconfig.ci.json" }));
    writeFileSync(join(proj, "lib/k.ts"), "export const k: bigint = 1n;\n");
    writeFileSync(join(proj, "src/sum.ts"), 'import { k } from "../lib/k.ts";\nexport const t = k + k;\n');
    assert.equal(call("--init"), 0);
    age();
  });
  after(() => rmSync(proj, { recursive: true, force: true }));

  test("a run writes the cache and the next run reads it, unless --no-cache", () => {
    assert.equal(call(), 0);
    assert.ok(existsSync(cachePath()));
    tamper();
    assert.equal(call(), 1, "the matching cache is what the check reads");
    assert.equal(call("--no-cache"), 0);
  });

  test("an edit to a file the program imports from outside src/ misses the cache", () => {
    assert.equal(call("--no-cache"), 0);
    tamper();
    writeFileSync(join(proj, "lib/k.ts"), "export const k: number = 1;\n");
    age();
    assert.equal(call(), 1, "k + k is no longer bigint arithmetic: the baseline must be lowered");
    writeFileSync(join(proj, "lib/k.ts"), "export const k: bigint = 1n;\n");
    age();
    assert.equal(call(), 0);
  });

  test("a new file under src/ misses the cache", () => {
    assert.equal(call(), 0);
    writeFileSync(join(proj, "src/more.ts"), "export const more = (a: bigint) => a * 2n;\n");
    age();
    assert.equal(call(), 1);
    rmSync(join(proj, "src/more.ts"));
    assert.equal(call(), 0);
  });

  test("a run the cache answers does not load the TypeScript API", () => {
    assert.equal(call(), 0);
    assert.ok(existsSync(cachePath()));
    const script = new URL("./check-money-arithmetic.ts", import.meta.url).href;
    const child = `
      import { registerHooks } from "node:module";
      const loaded = [];
      registerHooks({ resolve: (specifier, context, next) => { const r = next(specifier, context); loaded.push(r.url); return r; } });
      const { run } = await import(${JSON.stringify(script)});
      console.log = () => {};
      const code = run(process.argv[1], []);
      process.stdout.write(JSON.stringify({ code, typescript: loaded.filter((url) => url.includes("/typescript/")) }));
    `;
    const out = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", child, proj], { encoding: "utf8" }));
    assert.deepEqual(out, { code: 0, typescript: [] });
  });

  test("a scan that starts right after an edit is not cached", () => {
    rmSync(cachePath());
    writeFileSync(join(proj, "src/sum.ts"), 'import { k } from "../lib/k.ts";\nexport const t = k + k;\n');
    assert.equal(call(), 0);
    assert.equal(existsSync(cachePath()), false);
  });
});
