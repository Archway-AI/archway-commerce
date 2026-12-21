// Repo guard: HTML is escaped by escapeHtml in src/http/html.ts, never by hand. A hand-written entity (`&lt;`, `&amp;`, `&#39;`, …)
// in source code is how a second, slightly different escaper starts (PR #97 replaced one in the sanitizer). Comment lines and
// test files are not scanned. The files below already held one before the guard; they are outside the rich-text lane and keep
// their count, and the guard fails when any file gains one.
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const ENTITY = /&(?:lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/i;

/** Lines that held a hand-written entity when the guard was added, per file, and why each stays. */
const BASELINE: Record<string, { count: number; why: string }> = {
  "src/http/html.ts": { count: 1, why: "the escaper itself" },
  "src/fulfillment/slip-html.ts": { count: 4, why: "the packing-slip template's own attribute escaper (fulfillment lane)" },
  "src/notifications/liquid.ts": { count: 7, why: "Liquid's unescape filter: a table of entities to decode" },
  "src/orders/pages.ts": { count: 1, why: "the literal heading text \"Returns & Exchanges\" in markup (orders: not this lane's to edit)" },
  "src/customer/returns-portal.ts": { count: 1, why: "the literal heading text \"Returns & Exchanges\" in markup" },
  "src/customer/status.ts": { count: 1, why: "the literal heading text \"Returns & Exchanges\" in markup" },
  "src/customer/test-support.ts": { count: 1, why: "a test helper that decodes &amp; in a URL it reads back" },
  "scripts/pilot-store/catalogue.ts": { count: 1, why: "a pilot-store script that wraps fixture text in <p>" },
};

const isComment = (line: string) => /^\s*(?:\/\/|\/\*|\*)/.test(line);

test("no hand-written HTML entity in source outside src/http/html.ts and the recorded baseline", () => {
  const found: Record<string, number> = {};
  for (const file of globSync(["src/**/*.ts", "scripts/**/*.ts"], { cwd: ROOT })) {
    if (file.endsWith(".test.ts")) continue;
    const lines = readFileSync(`${ROOT}${file}`, "utf8").split("\n").filter((line) => !isComment(line) && ENTITY.test(line));
    if (lines.length) found[file] = lines.length;
  }
  const over = Object.entries(found).filter(([file, n]) => n > (BASELINE[file]?.count ?? 0)).map(([file, n]) => `${file}: ${n} line(s) with a hand-written entity; use escapeHtml from src/http/html.ts`);
  assert.deepEqual(over, []);
  // The baseline only shrinks: a file that dropped its entities must drop its entry, so the room cannot be reused.
  const stale = Object.entries(BASELINE).filter(([file, { count }]) => (found[file] ?? 0) < count).map(([file]) => file);
  assert.deepEqual(stale, []);
});
