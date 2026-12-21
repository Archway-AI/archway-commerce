// Without ON_ERROR_STOP, psql runs past a failed statement (a lock timeout in 0727's backfill) and exits 0 with the rows not
// recovered; with it, psql stops and exits 3. Every psql command the docs give that reads a file carries `-v ON_ERROR_STOP=1`, in every form a
// shell accepts: `-f file` and `-ffile`, `--file=file` and `--file file`, `< file`, inside `$(...)`, and over
// lines joined by a trailing backslash (the tenant-policy retry loop in docs/RUNBOOK.md), and `-Xf`, `<file` with no space,
// a pipe into psql, and `-f` after `2>&1`, a substitution or a quoted URL holding `&` or `$(...)`.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

/**
 * A shell line with what can hide a psql argument taken out (TAXREC13 item 5): a descriptor redirection (`2>&1`), and each `$(...)` and quoted
 * string that holds no psql command, innermost first, each left as one word. What is left of a psql command then runs to the next `|`, `;`, `&`,
 * `)` or backtick, so an `&` in a URL or a substitution as the target no longer ends it early.
 */
function normalise(line: string): string {
  // A here-string of a file's text (`<<< "$(cat file)"`, `<<< "$(< file)"`) reads the file: a redirection, as the lint reads it.
  let text = line.replace(/<<<\s*(["']?)\$\(\s*(?:cat\s+|<\s*)([^()\s]+)\s*\)\1/g, "< $2").replace(/\d*>&\d*-?/g, " ");
  for (let before = ""; before !== text;) {
    before = text;
    text = text.replace(/\$\(([^()]*)\)/g, (m, inner: string) => /\bpsql\b/.test(inner) ? m : "WORD")
      .replace(/"([^"]*)"/g, (m, inner: string) => /\bpsql\b/.test(inner) || inner === "WORD" ? m : '"WORD"')
      .replace(/'([^']*)'/g, (m, inner: string) => /\bpsql\b/.test(inner) || inner === "WORD" ? m : "'WORD'");
  }
  // A shell comment is no argument (TAXREC15 item 4): a flag written in it does not reach psql.
  // A `#` at the start of a line is a Markdown heading (or a whole-line comment), not text after a command: it is read, not dropped (Codex TAXREV14 P3).
  return text.replace(/(\S\s+)#.*$/, "$1");
}

/** `-v ON_ERROR_STOP=1` (or --set, --variable) as an argument of a psql command. */
const FLAG = /(?:\s-v\s*|\s--set[=\s]|\s--variable[=\s])ON_ERROR_STOP=1\b/;

/** Each psql command of a Markdown text that reads a file without ON_ERROR_STOP, as `<line> <the line as written>`. */
function unsafePsql(markdown: string): string[] {
  const unsafe: string[] = [];
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const start = i;
    let line = lines[i];
    while (line.endsWith("\\") && i + 1 < lines.length) line = `${line.slice(0, -1)} ${lines[++i].trim()}`;
    const text = normalise(line);
    // TAXREC14 item 8c: psql's \i (\ir, \include) in a -c or here-string, and an arguments array ("psql", ..., "-f", ...), read a file too.
    const includes = /\bpsql\b/.test(line) && /\\i(?:r|nclude(?:_relative)?)?\s+\S/.test(line);
    const array = /["']psql["']\s*,/.test(line) && /["'](?:-[A-Za-z]*f|--file(?:=[^"']*)?)["']/.test(line);
    // The flag counts only as an argument: of the psql command for \\i (the comment taken off), as an element for an array.
    const flagged = includes ? [...text.matchAll(/\bpsql\b[^`|;)&]*/g)].some((m) => FLAG.test(m[0]))
      : /["'](?:-v|--set|--variable)["']\s*,\s*["']ON_ERROR_STOP=1["']|["'](?:-vON_ERROR_STOP|--set=ON_ERROR_STOP|--variable=ON_ERROR_STOP)=1["']/.test(line);
    if ((includes || array) && !flagged) {
      unsafe.push(`${start + 1} ${line.trim()}`);
      continue;
    }
    for (const match of text.matchAll(/\bpsql\b[^`|;)&]*/g)) {
      const command = match[0];
      // -f in a group of short options (-Xf), --file, a redirection with or without a space, or a pipe into psql.
      const readsFile = /\s-[A-Za-z]*f(?:\s*\S|\s*$)|\s--file[=\s]\s*\S|(?<!<)<(?!<)\s*\S/.test(command) || /\|\s*$/.test(text.slice(0, match.index));
      if (readsFile && !FLAG.test(command)) unsafe.push(`${start + 1} ${line.trim()}`);
    }
  }
  return unsafe;
}

test("every psql command the docs give that runs a file stops on the first error", () => {
  const unsafe = globSync(["docs/**/*.md", "*.md"], { cwd: root }).flatMap((file) => unsafePsql(readFileSync(`${root}${file}`, "utf8")).map((hit) => `${file}:${hit}`));
  assert.deepEqual(unsafe, []);
});

test("each form that reads a file is caught without the flag and passes with it", () => {
  const forms = [
    "`psql \"$DATABASE_URL\" -f db/0727_tax_snapshot_recovery.sql`",
    "`psql \"$DATABASE_URL\" -fdb/0727_tax_snapshot_recovery.sql`",
    "`psql \"$DATABASE_URL\" --file=db/0727_tax_snapshot_recovery.sql`",
    "`psql \"$DATABASE_URL\" --file db/0727_tax_snapshot_recovery.sql`",
    "`psql \"$DATABASE_URL\" < db/0727_tax_snapshot_recovery.sql`",
    "psql \"$DATABASE_URL\" \\\n  -f db/0727_tax_snapshot_recovery.sql",
    "```sh\nif output=$(psql -X \"$DATABASE_URL_UNPOOLED\" -v VERBOSITY=verbose \\\n    -f db/activation/tenant_rls.sql 2>&1); then\n```",
    "```sh\nout=$(psql \"$DATABASE_URL\" --file=db/x.sql)\n```",
  ];
  for (const form of forms) {
    assert.equal(unsafePsql(form).length, 1, form);
    assert.deepEqual(unsafePsql(form.replace(/psql (-X )?"\$DATABASE_URL(_UNPOOLED)?"/, (m) => `${m} -v ON_ERROR_STOP=1`)), [], form);
  }
  assert.deepEqual(unsafePsql("`psql \"$DATABASE_URL\" -At -c \"select 1\"`\npoint a local `psql` at it"), [], "a command that reads no file, and prose");
});

// The shell forms the lint passed, each as [without the flag, with it].
test("the forms the lint missed: an adjacent redirection, a substitution or a quoted & before -f, -Xf, a pipe into psql, -f after 2>&1", () => {
  for (const [unsafe, safe] of [
    ["`psql \"$DATABASE_URL\"<db/x.sql`", "`psql \"$DATABASE_URL\" -v ON_ERROR_STOP=1<db/x.sql`"],
    ["`psql \"$(cat url.txt)\" -f db/x.sql`", "`psql \"$(cat url.txt)\" -v ON_ERROR_STOP=1 -f db/x.sql`"],
    ["`psql $(cat url.txt) -f db/x.sql`", "`psql $(cat url.txt) -v ON_ERROR_STOP=1 -f db/x.sql`"],
    ["`psql -Xf db/x.sql \"$DATABASE_URL\"`", "`psql -v ON_ERROR_STOP=1 -Xf db/x.sql \"$DATABASE_URL\"`"],
    ["`cat db/x.sql | psql \"$DATABASE_URL\"`", "`cat db/x.sql | psql -v ON_ERROR_STOP=1 \"$DATABASE_URL\"`"],
    ["`psql \"$DATABASE_URL\" 2>&1 -f db/x.sql`", "`psql \"$DATABASE_URL\" -v ON_ERROR_STOP=1 2>&1 -f db/x.sql`"],
    ["`psql \"postgres://u:$(cat pw.txt)@h/db\" -f db/x.sql`", "`psql \"postgres://u:$(cat pw.txt)@h/db\" -f db/x.sql -v ON_ERROR_STOP=1`"],
    ["`psql \"postgres://u@h/db?sslmode=require&application_name=x\" -f db/x.sql`", "`psql \"postgres://u@h/db?sslmode=require&application_name=x\" -v ON_ERROR_STOP=1 -f db/x.sql`"],
    ["`psql 'postgres://u@h/db?a=1&b=2' -f db/x.sql`", "`psql 'postgres://u@h/db?a=1&b=2' -f db/x.sql -v ON_ERROR_STOP=1`"],
  ]) {
    assert.equal(unsafePsql(unsafe).length, 1, unsafe);
    assert.deepEqual(unsafePsql(safe), [], safe);
  }
});

// A here-string or -c that runs \\i, xargs handing psql the file, and an arguments array.
test("the forms that read a file through \\i, xargs or an arguments array are caught without the flag and pass with it", () => {
  for (const [unsafe, safe] of [
    ["`psql \"$DATABASE_URL\" <<< '\\i db/x.sql'`", "`psql \"$DATABASE_URL\" -v ON_ERROR_STOP=1 <<< '\\i db/x.sql'`"],
    ["`psql \"$DATABASE_URL\" -c '\\i db/x.sql'`", "`psql \"$DATABASE_URL\" -v ON_ERROR_STOP=1 -c '\\i db/x.sql'`"],
    ["`ls db/*.sql | xargs -n1 psql \"$DATABASE_URL\" -f`", "`ls db/*.sql | xargs -n1 psql \"$DATABASE_URL\" -v ON_ERROR_STOP=1 -f`"],
    ["```ts\nexecFileSync(\"psql\", [url, \"-f\", \"db/x.sql\"]);\n```", "```ts\nexecFileSync(\"psql\", [url, \"-v\", \"ON_ERROR_STOP=1\", \"-f\", \"db/x.sql\"]);\n```"],
  ]) {
    assert.equal(unsafePsql(unsafe).length, 1, unsafe);
    assert.deepEqual(unsafePsql(safe), [], safe);
  }
});

test("the tenant-policy retry loop in docs/RUNBOOK.md is caught when its flag is taken off", () => {
  const runbook = readFileSync(`${root}docs/RUNBOOK.md`, "utf8");
  const loop = 'if output=$(psql -X "$DATABASE_URL_UNPOOLED" -v ON_ERROR_STOP=1 -v VERBOSITY=verbose \\';
  assert.ok(runbook.includes(loop), "the loop is where this test looks for it");
  assert.match(unsafePsql(runbook.replace(loop, loop.replace(" -v ON_ERROR_STOP=1", ""))).join("\n"), /psql -X "\$DATABASE_URL_UNPOOLED" -v VERBOSITY=verbose\s+-f db\/activation\/tenant_rls\.sql/);
});

// TAXREC13 item 1 (Codex TAXREV11 P1a): a listed order is no evidence that a database is disposable. In the 0724-0732 deploy contract, every
// sentence that has the operator re-seed or rebuild a database (quoted command output aside) carries the condition that its owner declared it
// disposable, or is a prohibition; and the runner's dry run comes before the list.
test("the 0724-0732 deploy contract never says to re-seed or rebuild without the owner's declaration that the database is disposable", () => {
  const docs = readFileSync(`${root}docs/migrations.md`, "utf8");
  const start = docs.indexOf("**Deploy contract for 0724-0732");
  const section = docs.slice(start, docs.indexOf("\nFulfilment stock record", start));
  assert.ok(start > 0 && section.length > 1000, "the contract is where this test looks for it");
  assert.deepEqual(unconditionalRebuild(section), []);
  const step1 = section.slice(section.indexOf("\n1. "), section.indexOf("\n2. "));
  assert.ok(step1.indexOf("db-migrate-remote.ts") >= 0 && step1.indexOf("db-migrate-remote.ts") < step1.indexOf("number-money-timeline.ts --list"), "step 1 runs the dry run first");
  assert.match(step1, /ask the database's owner/);
  // Step 1 is read-only, and the backfill writes. Run before the chain, its historic refund beside a
  // numbered edit and refund makes the order LEGACY and stops 0732; run after the chain, the order is HISTORIC. So the backfill comes after step
  // 3, never in step 1, and the shape a backfill run before the chain leaves is an accepted limit: stop and ask the owner.
  assert.doesNotMatch(step1, /backfill-refund-records/, "step 1 runs only read-only commands");
  const step3 = section.slice(section.indexOf("\n3. "), section.indexOf("\n4. "));
  assert.match(step3, /backfill-refund-records\.ts --apply/, "the backfill runs once the chain is applied");
  assert.match(step3, /never before/);
  // TAXREC16 (Codex TAXREV14 P1): the pending count decides step 3, not an earlier run: a run as a role that row-level security restricted
  // exited 0 and wrote nothing. The step must not say to skip the backfill after an earlier run, and must not let the operator go on to
  // step 6 before the backfill has exited 0 and a privileged list reports none pending.
  assert.doesNotMatch(step3, /only if it never ran/i, "an earlier run does not excuse the backfill");
  assert.match(step3, /whenever the privileged list reports a refund transaction with no refund record/);
  assert.match(step3, /an earlier run that exited 0 is not evidence/);
  // Codex TAXREV15 P3: the second trigger stands on its own: removing it left the test green.
  assert.match(step3, /whenever you cannot show that an earlier run saw every row/);
  assert.match(step3, /Do not go on to step 6 until the backfill has exited 0 and a privileged `--list` reports `0 refund transactions have no refund record\.`/);
  assert.match(step3, /on a `SHARED` line \(exit 1\), stop, and ask the database's owner/);
  const step4 = section.slice(section.indexOf("\n4. "), section.indexOf("\n5. "));
  // Where the docs quote db/0732's re-seed message, the same paragraph says it does not decide, and gives
  // the runner's guardrail.
  const quoted = docs.split("\n").find((p) => p.includes("Re-seed the database with this revision's seed (the demo is synthetic)"));
  assert.match(quoted ?? "", /it does not decide what to do[\s\S]*Ask the database's owner before you change anything[\s\S]*declared disposable[\s\S]*Never wipe a hosted or populated database on this evidence/);
  assert.match(step4, /Accepted limit: where the refund backfill already ran before the chain[\s\S]*?stop, and ask the database's owner\./);
  // 0732 stops on every such shape, not only beside a numbered edit and refund: two historic refunds with no edit, or a
  // historic refund beside one numbered refund. Steps 3 and 4 name them all.
  for (const step of [step3, step4]) assert.match(step, /a refund row with no number beside any money row other than the order's placement payments \(a numbered edit, refund, payment or Base refund request\), or two such refund rows/);
});

/**
 * A prohibition governs the verb (TAXREC14 item 5): "do not", "don't", "never", "must not", "no advice to", before it, with at most four words
 * between that are fillers or other verbs of the same list ("Do not delete, rebuild or re-seed"). A "no" that qualifies a noun ("no number,
 * rebuild") is not one.
 */
const PROHIBITED = /\b(?:not|never|don't|nor|no advice to)\s+(?:(?:ever|try|to|be|it|the|this|that|a|any|simply|just|or|and|delete|drop|wipe|reset|rebuild|re-?seed),?\s+){0,4}(?:re-?seed|rebuil[dt]|drop|reset|wipe)/i;

/**
 * A bold title (TAXREC15 item 4): a label whose parentheses name only lanes or rounds, "**Re-seed contract (TAXREC11, TAXREC12).**". A bold
 * sentence whose parentheses say anything else ("**Rebuild the database (including all orders).**") is an instruction and is read.
 */
const TITLE = /\*\*[A-Z][^*]*\((?:[A-Z][A-Z0-9-]*\d[A-Z0-9-]*(?:,\s*)?)+\)[.:]\*\*/g;

/** The owner's declaration as the condition: "declared (it) disposable", not negated before it ("has not declared", "unless", "without"). */
const DECLARED = (s: string) => /declared (?:it )?disposable/.test(s) && !/\b(?:not|never|hasn't|unless|without)\b(?:\s+\S+){0,4}?\s+declared (?:it )?disposable/i.test(s);

/** The sentences of `text` (quoted command output aside) that have the operator re-seed or rebuild a database with neither the owner's declaration nor a prohibition. */
function unconditionalRebuild(text: string): string[] {
  const sentences = text.replace(/`[^`]*`/g, "CODE").replace(TITLE, "").split(/(?<=[.:;])\s+(?=[A-Z0-9])/);
  return sentences.filter((s) => /re-?seed|rebuil[dt]|\b(?:drop|reset|wipe)\b[^.]*\bdatabase\b/i.test(s) && !DECLARED(s) && !PROHIBITED.test(s));
}

// TAXREC14 item 5 (Codex TAXREV12 P3): a word like "no" that qualifies something else is not a prohibition. Each sentence below tells the
// operator to rebuild; each is caught. Each prohibition passes.
test("the owner-declaration check reads a prohibition only where one governs the re-seed or rebuild", () => {
  for (const sentence of ["If a listed order has no number, rebuild the database.", "**Re-seed the database.** Then run again.",
    // A negation elsewhere in the sentence, and the other verbs that wipe a database.
    "If the list is not empty, re-seed the database.", "Drop the database.", "Reset the demo database.", "Wipe the database and start again."]) {
    assert.deepEqual(unconditionalRebuild(sentence), [sentence], sentence);
  }
  for (const sentence of ["Do not re-seed it.", "Never rebuild a database on this evidence.", "The operator must not re-seed a populated database.",
    "Don't rebuild it.", "Re-seed only a database its owner has declared disposable."]) {
    assert.deepEqual(unconditionalRebuild(sentence), [], sentence);
  }
});

// TAXREC15 item 4 (Codex TAXREV13 P3): a bold full instruction is an instruction, not a title; a condition that negates the owner's declaration is
// not the declaration; the flag must be an argument of the psql command, not a comment; a here-string that passes a file's text reads a file.
test("a bold instruction, a negated declaration, a flag in a comment and a here-string of a file are caught", () => {
  // Codex TAXREV14 P3: a Markdown heading that holds a psql command is read, not dropped as a shell comment.
  assert.equal(unsafePsql("### Run `psql \"$DATABASE_URL\" -f sample.sql`").length, 1);
  assert.deepEqual(unsafePsql("### Run `psql \"$DATABASE_URL\" -v ON_ERROR_STOP=1 -f sample.sql`"), []);
  for (const sentence of ["**Rebuild the database (including all orders).**", "If the owner has not declared it disposable, rebuild the database.",
    "Unless its owner has declared it disposable, re-seed the database."]) {
    assert.deepEqual(unconditionalRebuild(sentence), [sentence], sentence);
  }
  for (const sentence of ["**Re-seed contract (TAXREC11, TAXREC12).** Re-seed only a database its owner has declared disposable."]) {
    assert.deepEqual(unconditionalRebuild(sentence), [], sentence);
  }
  for (const [unsafe, safe] of [
    ["`psql \"$DATABASE_URL\" -c '\\i db/x.sql' # add -v ON_ERROR_STOP=1`", "`psql \"$DATABASE_URL\" -v ON_ERROR_STOP=1 -c '\\i db/x.sql' # it stops`"],
    ["`psql \"$DATABASE_URL\" <<< \"\\i db/x.sql\" # ON_ERROR_STOP=1`", "`psql \"$DATABASE_URL\" -v ON_ERROR_STOP=1 <<< \"\\i db/x.sql\"`"],
    ["`psql \"$DATABASE_URL\" -f db/x.sql # -v ON_ERROR_STOP=1`", "`psql \"$DATABASE_URL\" -v ON_ERROR_STOP=1 -f db/x.sql`"],
    ["`psql \"$DATABASE_URL\" <<< \"$(cat db/x.sql)\"`", "`psql \"$DATABASE_URL\" -v ON_ERROR_STOP=1 <<< \"$(cat db/x.sql)\"`"],
    ["`psql \"$DATABASE_URL\" <<< \"$(< db/x.sql)\"`", "`psql \"$DATABASE_URL\" -v ON_ERROR_STOP=1 <<< \"$(< db/x.sql)\"`"],
  ]) {
    assert.equal(unsafePsql(unsafe).length, 1, unsafe);
    assert.deepEqual(unsafePsql(safe), [], safe);
  }
  assert.deepEqual(unsafePsql("`psql \"$DATABASE_URL\" <<< \"select 1\"`"), [], "a here-string that reads no file");
});
