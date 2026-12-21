import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isTest, sourceFiles, withoutComments } from "../shop/files.ts";

/** Checks shipped engine source and tests for `any`, unreasoned suppressions, and leftover `.only` calls. */
export function findHygieneViolations(files: { path: string; text: string }[]): string[] {
  const problems: string[] = [];
  for (const { path, text } of files) {
    const code = withoutComments(text);
    const shipped = path.startsWith("src/") && !isTest(path);
    if (shipped && /(?:^|[^\w$])(?::\s*any\b|as\s+any\b)/m.test(code)) {
      problems.push(`${path}: uses \`any\` in shipped code; narrow \`unknown\` or type the boundary explicitly`);
    }
    if (path !== "src/ops/code-hygiene.test.ts") {
      if (/@ts-ignore\b|@ts-nocheck\b/.test(text)) {
        problems.push(`${path}: uses @ts-ignore or @ts-nocheck; fix the type or use @ts-expect-error with a reason`);
      }
      if (/@ts-expect-error[ \t]*(?:\*\/)?[ \t]*$/m.test(text)) {
        problems.push(`${path}: @ts-expect-error without an inline reason`);
      }
      if (/eslint-disable(?:-next-line|-line)?[ \t]*(?:\*\/)?[ \t]*$/m.test(text)) {
        problems.push(`${path}: eslint-disable without a rule name and reason`);
      }
      if (isTest(path) && /\b(?:test|it|describe)\.only\s*\(/.test(code)) {
        problems.push(`${path}: leftover .only() in test file`);
      }
    }
  }
  return problems;
}

describe("repository code hygiene", () => {
  test("shipped src has no `any`, no unreasoned suppressions, and tests have no `.only`", () => {
    const files = sourceFiles("src", "scripts");
    assert.deepEqual(findHygieneViolations(files), []);
  });
});
