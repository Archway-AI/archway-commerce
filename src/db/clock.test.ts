import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isTest, sourceFiles, withoutComments } from "../shop/files.ts";
import { dbNow } from "./clock.ts";

/** Queues whose next_attempt_at is written only from an injected JS clock, never by Postgres now(): "due" is judged on that same clock, and dbNow would mix clocks. */
const JS_STAMPED_QUEUES: Record<string, string> = {
  "src/governance/outcome-outbox.ts": "reportOutcome, sendClaim and deliverDue stamp next_attempt_at from the clock() passed in (lease and backoff)",
};

/** Checks shipped source files for queue/retry due-row queries that compare Postgres timestamps with the JS process clock or hand-roll clock_timestamp(). */
export function findClockViolations(files: { path: string; code: string }[]): string[] {
  const problems: string[] = [];
  for (const { path, code } of files) {
    if (path === "src/db/clock.ts") continue;
    if (/\?\s*sql`[^`]*`\s*:\s*sql`clock_timestamp\(\)`/.test(code)) {
      problems.push(`${path}: hand-rolls clock_timestamp() ternary; import dbNow(opts.now) from src/db/clock.ts`);
    }
    if (!(path in JS_STAMPED_QUEUES) && /next_attempt_at\s*<=\s*\$\{\s*(?:now|new\s+Date\s*\(\s*\))\s*\}/.test(code)) {
      problems.push(`${path}: compares next_attempt_at to the JS clock; use dbNow(opts.now) from src/db/clock.ts`);
    }
    if (/updated_at\s*>\s*\$\{\s*(?:now|new\s+Date\s*\(\s*\))\s*\}(?:::timestamptz)?\s*-/.test(code)) {
      problems.push(`${path}: compares retry updated_at to the JS clock; use dbNow(opts.now) from src/db/clock.ts`);
    }
  }
  return problems;
}

describe("database clock guardrail", () => {
  test("dbNow returns SQL fragments for both unpinned and pinned clocks", () => {
    assert.ok(dbNow());
    assert.ok(dbNow(new Date("2026-12-06T00:00:00Z")));
  });

  test("queue and retry workers compare DB-stamped timestamps through dbNow(opts.now)", () => {
    const shipped = sourceFiles("src").filter((f) => !isTest(f.path)).map((f) => ({ path: f.path, code: withoutComments(f.text) }));
    assert.deepEqual(findClockViolations(shipped), []);
  });
});
