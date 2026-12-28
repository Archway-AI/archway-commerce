// Pure helpers for a code discount's unique codes: the generator, the paste/CSV parser and the readers of the engine's answers.
// No React, no fetch. The generator takes its random source, so a test can fix it; the card passes crypto.getRandomValues.

/** The engine's per-batch cap (MAX_BULK_CODES in src/admin/redeem-codes.ts). */
export const MAX_BATCH = 250;
export const MIN_CODE_LENGTH = 6;
export const MAX_CODE_LENGTH = 16;
export const MAX_PREFIX_LENGTH = 32;
/** The engine stores codes of at most 255 characters. */
const MAX_STORED_CODE = 255;
/** Upper-case letters and digits that cannot be mistaken for one another: no 0, O, 1, I or L. */
export const CODE_CHARSET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export type GenerateSettings = { prefix: string; count: number; length: number };
export type SettingsError = { field: "prefix" | "count" | "length"; message: string };

/** The prefix as stored: trimmed and upper case (the engine upper-cases every code). */
export const normalizePrefix = (prefix: string): string => prefix.trim().toUpperCase();

export function settingsErrors(s: GenerateSettings): SettingsError[] {
  const errors: SettingsError[] = [];
  const prefix = normalizePrefix(s.prefix);
  if (prefix.length > MAX_PREFIX_LENGTH) errors.push({ field: "prefix", message: `Use at most ${MAX_PREFIX_LENGTH} characters for the prefix.` });
  else if (!/^[A-Z0-9_-]*$/.test(prefix)) errors.push({ field: "prefix", message: "The prefix can use letters, numbers, dashes and underscores." });
  if (!Number.isInteger(s.count) || s.count < 1 || s.count > MAX_BATCH) errors.push({ field: "count", message: `Make from 1 to ${MAX_BATCH} codes at a time.` });
  if (!Number.isInteger(s.length) || s.length < MIN_CODE_LENGTH || s.length > MAX_CODE_LENGTH) {
    errors.push({ field: "length", message: `The random part is from ${MIN_CODE_LENGTH} to ${MAX_CODE_LENGTH} characters.` });
  }
  return errors;
}

/** How many different codes the settings can make; a batch needs at most this many. Infinity is never returned: the number is capped at MAX_SAFE_INTEGER. */
export const codeSpace = (length: number): number => Math.min(Number.MAX_SAFE_INTEGER, CODE_CHARSET.length ** length);

/**
 * `count` different codes: the prefix, then `length` characters from CODE_CHARSET. `random` returns a number in [0, 1), as Math.random does.
 * `taken` are codes to avoid (the ones already on the screen). Throws on settings that settingsErrors refuses.
 */
export function generateCodes(s: GenerateSettings, random: () => number, taken: ReadonlySet<string> = new Set()): string[] {
  const errors = settingsErrors(s);
  if (errors.length) throw new RangeError(errors[0]?.message ?? "Check the settings.");
  const prefix = normalizePrefix(s.prefix);
  if (s.count > codeSpace(s.length)) throw new RangeError("That length can't make that many different codes.");
  const out = new Set<string>();
  // A bounded loop: a collision is rare, but a source stuck on one value must not hang the page.
  for (let tries = 0; out.size < s.count && tries < s.count * 50 + 100; tries++) {
    let body = "";
    for (let i = 0; i < s.length; i++) body += CODE_CHARSET[Math.min(CODE_CHARSET.length - 1, Math.floor(random() * CODE_CHARSET.length))];
    const code = prefix + body;
    if (!taken.has(code)) out.add(code);
  }
  if (out.size < s.count) throw new RangeError("Couldn't make enough different codes. Try a longer code.");
  return [...out];
}

/** A small seeded source (mulberry32) for the examples a merchant sees: the same seed shows the same examples, so a render can be repeated. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** A random source from the browser's crypto, uniform in [0, 1). */
export function cryptoRandom(): () => number {
  return () => {
    const buf = new Uint32Array(1);
    globalThis.crypto.getRandomValues(buf);
    return (buf[0] ?? 0) / 2 ** 32;
  };
}

export type ParsedCodes = {
  /** Distinct codes in the order first seen, upper case. */
  codes: string[];
  /** Codes seen more than once (upper case, once each). */
  duplicates: string[];
  /** Codes the engine would refuse before the shop is asked: not ASCII, a line break, too long. */
  invalid: { code: string; reason: string }[];
  /** How many distinct codes there are beyond what one batch takes. */
  overflow: number;
};

export function previewCodes(codes: readonly string[], taken: ReadonlySet<string>) {
  const ready: string[] = [];
  const check: string[] = [];
  const alreadyThere: string[] = [];
  for (const code of codes) {
    if (taken.has(code)) alreadyThere.push(code);
    else if (/\s/.test(code)) check.push(code);
    else ready.push(code);
  }
  return { ready, check, alreadyThere };
}

const reasonFor = (code: string): string | null => {
  if (/[^\x00-\x7F]/.test(code)) return "Invalid characters. Use ASCII only.";
  if (code.length > MAX_STORED_CODE) return `Codes are at most ${MAX_STORED_CODE} characters.`;
  return null;
};

/**
 * Codes from pasted text (split on new lines, commas, semicolons and tabs) or from a file (`file: true`: one code per line, the first column,
 * and a header row named "Code" skipped, so a file exported here can be imported again). Codes are upper-cased and repeats counted once.
 */
export function parseCodes(text: string, opts: { file?: boolean } = {}): ParsedCodes {
  let tokens: string[];
  if (opts.file) {
    const lines = text.replace(/^﻿/, "").split(/\r\n|\r|\n/);
    tokens = lines.map((line) => unguarded(firstCell(line)));
    if (tokens[0]?.trim().toLowerCase() === "code") tokens = tokens.slice(1);
  } else {
    tokens = text.split(/[\r\n,;\t]+/);
  }
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const invalid: ParsedCodes["invalid"] = [];
  const valid: string[] = [];
  for (const raw of tokens) {
    const code = raw.trim().replace(/^"(.*)"$/, "$1").trim().toUpperCase();
    if (!code) continue;
    if (seen.has(code)) { duplicates.add(code); continue; }
    seen.add(code);
    const reason = reasonFor(code);
    if (reason) invalid.push({ code, reason });
    else valid.push(code);
  }
  return { codes: valid.slice(0, MAX_BATCH), duplicates: [...duplicates], invalid, overflow: Math.max(0, valid.length - MAX_BATCH) };
}

/** The export writes a cell that starts like a formula (=, +, -, @) behind an apostrophe (src/importer/csv.ts); a file read back drops it. */
const unguarded = (cell: string): string => {
  const t = cell.trim();
  return /^'[=+\-@]/.test(t) && !/^'[+-]?\d+(\.\d+)?$/.test(t) ? t.slice(1) : cell;
};

/** The first cell of a CSV line; a quoted cell may hold commas. */
function firstCell(line: string): string {
  const t = line.trimStart();
  if (t.startsWith('"')) {
    const end = t.indexOf('"', 1);
    return end < 0 ? t.slice(1) : t.slice(1, end);
  }
  const comma = t.indexOf(",");
  return comma < 0 ? t : t.slice(0, comma);
}

// ---- the engine's answers ------------------------------------------------------------------------------------------------------------

export type RedeemCodeRow = { id: string; code: string; usedCount: number; createdAt: string };
export type RedeemCodePage = {
  codes: RedeemCodeRow[];
  /** Every code of the discount, its own first code included. */
  totalCount: number;
  totalUsed: number;
  /** How many codes the search matches. */
  matchCount: number;
  pageInfo: { hasNextPage: boolean; nextCursor: string | null };
};

export function readPage(data: unknown): RedeemCodePage | null {
  if (typeof data !== "object" || data === null) return null;
  const d = data as Partial<RedeemCodePage>;
  if (!Array.isArray(d.codes) || typeof d.totalCount !== "number" || typeof d.totalUsed !== "number" || typeof d.pageInfo !== "object" || d.pageInfo === null) return null;
  return {
    codes: d.codes.filter((c): c is RedeemCodeRow => typeof c?.id === "string" && typeof c.code === "string"),
    totalCount: d.totalCount, totalUsed: d.totalUsed, matchCount: typeof d.matchCount === "number" ? d.matchCount : d.codes.length,
    pageInfo: { hasNextPage: d.pageInfo.hasNextPage === true, nextCursor: typeof d.pageInfo.nextCursor === "string" ? d.pageInfo.nextCursor : null },
  };
}

export type AddOutcome = { imported: number; failed: number; failures: { code: string; message: string }[] };

/** What a bulk add did: the engine's creation row, with each refused code and why. */
export function readAddOutcome(data: unknown): AddOutcome | null {
  if (typeof data !== "object" || data === null) return null;
  const d = data as { importedCount?: unknown; failedCount?: unknown; codes?: unknown };
  if (typeof d.importedCount !== "number" || typeof d.failedCount !== "number") return null;
  const failures: AddOutcome["failures"] = [];
  if (Array.isArray(d.codes)) {
    for (const r of d.codes as { code?: unknown; errors?: { message?: unknown }[] }[]) {
      const message = r?.errors?.[0]?.message;
      if (typeof r?.code === "string" && typeof message === "string") failures.push({ code: r.code, message });
    }
  }
  return { imported: d.importedCount, failed: d.failedCount, failures };
}

export const exportPath = (discountId: string): string => `/api/admin/discounts/${encodeURIComponent(discountId)}/redeem-codes/export.csv`;
