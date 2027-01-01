// The blocked private identifier scan, with no dependencies beyond Node, so the worker threads scripts/oss-hygiene.ts starts load only this file.
import { hash } from "node:crypto";
import { isMainThread, parentPort, workerData } from "node:worker_threads";

/** Where a file names a blocked private identifier: the digest prefixes found and the first line that has one. */
export type BlockedTokenHit = { digests: string[]; line: number };

const COMPOUND_SPAN = /[a-z0-9]+(?:[._-][a-z0-9]+)*/gi;
// A percent escape or a string escape would otherwise join the word after it: "%2Fname" and "\\nname" both hide "name".
const ESCAPE_BEFORE_WORD = /%[0-9a-f]{2}|\\(?:u[0-9a-f]{4}|x[0-9a-f]{2}|[bfnrtv])/gi;
const MAX_TOKEN_PARTS = 4;

export function addSpanTokens(span: string, add: (token: string) => void): void {
  const lower = span.toLowerCase();
  add(lower);

  const labels = lower.split(".");
  for (let i = 0; i < labels.length; i++) {
    add(labels[i]);
    if (i + 1 < labels.length) add(`${labels[i]}.${labels[i + 1]}`);
  }

  // Every run of one to four parts, with the separators it was written with: "ops-example-host-01" yields "example-host".
  const parts = lower.split(/([._-])/);
  for (let start = 0; start < parts.length; start += 2) {
    let run = parts[start];
    add(run);
    for (let n = 1; n < MAX_TOKEN_PARTS && start + 2 * n < parts.length; n++) {
      run += parts[start + 2 * n - 1] + parts[start + 2 * n];
      add(run);
    }
  }

  // The same for camel case words: "exampleBrandEmail" yields "examplebrand".
  if (!/[a-z0-9][A-Z]/.test(span)) return;
  for (const part of span.split(/[._-]/)) {
    const words = part.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/);
    for (let start = 0; start < words.length; start++) {
      for (let n = 1; n <= MAX_TOKEN_PARTS && start + n <= words.length; n++) {
        add(words.slice(start, start + n).join("").toLowerCase());
      }
    }
  }
}

function isSpanChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 45 || code === 46 || code === 95;
}

// Escapes start with % or \, which already end spans, so re-scanning only the span run after each escape avoids copying text.
export function forEachSpan(text: string, visit: (span: string) => void): void {
  const spans = new RegExp(COMPOUND_SPAN);
  for (let m = spans.exec(text); m !== null; m = spans.exec(text)) visit(m[0]);
  const escapes = new RegExp(ESCAPE_BEFORE_WORD);
  for (let m = escapes.exec(text); m !== null; m = escapes.exec(text)) {
    const start = m.index + m[0].length;
    let end = start;
    while (end < text.length && isSpanChar(text.charCodeAt(end))) end++;
    if (end === start) continue;
    const run = text.slice(start, end);
    spans.lastIndex = 0;
    for (let r = spans.exec(run); r !== null; r = spans.exec(run)) visit(r[0]);
  }
}

export type CleanCache = { spans: Set<string>; tokens: Set<string> };
export const newCleanCache = (): CleanCache => ({ spans: new Set(), tokens: new Set() });

function blockedTokenDigests(text: string, blocked: ReadonlySet<string>, clean: CleanCache): string[] {
  const hits = new Set<string>();
  let found = false;
  const check = (token: string) => {
    if (clean.tokens.has(token)) return;
    const digest = hash("sha256", token, "hex");
    if (blocked.has(digest)) {
      found = true;
      hits.add(digest.slice(0, 12));
    } else {
      clean.tokens.add(token);
    }
  };
  forEachSpan(text, (span) => {
    if (clean.spans.has(span)) return;
    found = false;
    addSpanTokens(span, check);
    if (!found) clean.spans.add(span);
  });
  return [...hits];
}

export function blockedTokenHit(text: string, blocked: ReadonlySet<string>, clean: CleanCache): BlockedTokenHit | null {
  const digests = blockedTokenDigests(text, blocked, clean);
  if (digests.length === 0) return null;
  const line = text.split("\n").findIndex((l) => blockedTokenDigests(l, blocked, clean).length > 0);
  return { digests, line: line + 1 };
}

export type BlockedTokenJob = { files: [string, string][]; blocked: string[] };

const job = isMainThread ? undefined : (workerData as { blockedTokenScan?: BlockedTokenJob } | null)?.blockedTokenScan;
if (job) {
  const blocked = new Set(job.blocked);
  const clean = newCleanCache();
  parentPort?.postMessage(job.files.map(([path, text]) => [path, blockedTokenHit(text, blocked, clean)]));
}
