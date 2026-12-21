// Test helper for the guardrail tests: the source files they scan.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("../../", import.meta.url).pathname;

/** Every .ts file under the given folders (relative to the repository root), skipping node_modules and Rust build output. */
export function sourceFiles(...folders: string[]) {
  return sourceFilesAt(ROOT, ...folders);
}

export function sourceFilesAt(root: string, ...folders: string[]): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "target" || entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts")) out.push({ path: relative(root, full), text: readFileSync(full, "utf8") });
    }
  };
  for (const folder of folders) walk(join(root, folder));
  return out;
}

export const isTest = (path: string) => path.endsWith(".test.ts") || path.endsWith("test-support.ts");

/** The code of a file: line comments and block comments blanked, so a rule is not tripped by prose that names a variable. */
export const withoutComments = (text: string) =>
  text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
