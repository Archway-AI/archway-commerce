// Which of the repository's test files (scripts/lib/test-run.ts DEFAULT_PATTERNS) need no database. A test needs one when it, or any local module it
// imports (followed transitively), names DATABASE_URL, makes a test database, or opens a pg connection. Conservative by design: a module that only
// could connect makes its tests count as database tests, so `fast` runs fewer tests, never one that fails for want of Postgres.
// A test file can say otherwise in its first five lines with the comment `// pnpm verify fast: needs no database` (for a test whose imports could
// connect but never do). `fast` runs it with DATABASE_URL unset, so a wrong claim fails there.
import { existsSync, globSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { DEFAULT_PATTERNS } from "../lib/test-run.ts";

const NEEDS_DATABASE = /DATABASE_URL|testDatabase\(|ensureTemplate\(|createDb\(|new pg\.(?:Client|Pool)\(|from "pg"|from 'pg'/;
const DECLARED = /^\/\/ pnpm verify fast: needs no database$/m;
const LOCAL_IMPORT = /(?:from\s+|import\s*\(\s*|import\s+)["'](\.{1,2}\/[^"']+)["']/g;

/** Every test file the repo's runner would pick, relative to `root`, sorted, split by whether it needs a database. */
export function classifyTests(root: string, patterns: readonly string[] = DEFAULT_PATTERNS): { noDatabase: string[]; database: string[] } {
  const files = globSync([...patterns], { cwd: root }).sort();
  const memo = new Map<string, boolean>();
  const needs = (file: string, stack: Set<string>): boolean => {
    const known = memo.get(file);
    if (known !== undefined) return known;
    if (stack.has(file)) return false; // a cycle: the answer comes from the first visit
    stack.add(file);
    let text = "";
    try { text = readFileSync(file, "utf8"); } catch { /* a missing import is the test's problem, not ours */ }
    let result = NEEDS_DATABASE.test(text);
    if (!result) {
      for (const [, spec] of text.matchAll(LOCAL_IMPORT)) {
        const target = resolve(dirname(file), spec);
        const candidates = [target, `${target}.ts`, join(target, "index.ts")];
        const found = candidates.find((c) => /\.(?:[cm]?[jt]s|tsx)$/.test(c) && existsSync(c));
        if (found && needs(found, stack)) { result = true; break; }
      }
    }
    stack.delete(file);
    memo.set(file, result);
    return result;
  };
  const noDatabase: string[] = [];
  const database: string[] = [];
  const declared = (file: string) => DECLARED.test(readFileSync(file, "utf8").split("\n").slice(0, 5).join("\n"));
  for (const file of files) {
    const path = resolve(root, file);
    (!declared(path) && needs(path, new Set()) ? database : noDatabase).push(relative(root, path));
  }
  return { noDatabase, database };
}

if (import.meta.main) {
  const { noDatabase, database } = classifyTests(process.cwd());
  console.log(`${noDatabase.length} test files need no database, ${database.length} do`);
  if (process.argv.includes("--list")) for (const f of noDatabase) console.log(f);
}
