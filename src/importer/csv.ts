// RFC 4180 CSV, as Shopify writes and reads it: comma separated, double quotes, doubled quotes inside, CRLF or LF, an optional UTF-8 byte order mark.
export function parseCsv(input: string, { keepBlankRows = false } = {}): string[][] {
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false, started = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false; } else field += ch;
    } else if (ch === '"' && field === "") { quoted = true; started = true; }
    else if (ch === ",") { row.push(field); field = ""; started = true; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      if (started || field !== "") { row.push(field); rows.push(row); }
      else if (keepBlankRows) rows.push([]);
      row = []; field = ""; started = false;
    } else { field += ch; started = true; }
  }
  if (quoted) throw new Error("the CSV ends inside a quoted cell");
  if (started || field !== "") { row.push(field); rows.push(row); }
  return rows;
}

// A cell a spreadsheet would read as a formula (=, +, -, @, tab or carriage return first) is written behind an apostrophe, as Shopify's own exports
// write phone numbers, so a shopper's text cannot run in the merchant's spreadsheet. A plain number keeps its sign. The reader takes the apostrophe
// off again, so an export imported back reads the value it was given.
const FORMULA_START = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^[+-]?\d+(\.\d+)?$/;
const neutralised = (s: string) => (FORMULA_START.test(s) && !PLAIN_NUMBER.test(s) ? `'${s}` : s);
const restored = (s: string) => (s.startsWith("'") && FORMULA_START.test(s.slice(1)) && !PLAIN_NUMBER.test(s.slice(1)) ? s.slice(1) : s);

/** Rows as objects keyed by header; blank lines are dropped, a short row is padded with empty cells. */
export function parseCsvRecords(input: string): { headers: string[]; records: Record<string, string>[] } {
  const [headers, ...rest] = parseCsv(input);
  if (!headers) return { headers: [], records: [] };
  const names = headers.map((h) => restored(h).trim());
  return { headers: names, records: rest.filter((r) => r.some((c) => c !== "")).map((r) => Object.fromEntries(names.map((h, i) => [h, restored(r[i] ?? "")]))) };
}

const cell = (value: string | number | boolean | null | undefined): string => {
  const s = value === null || value === undefined ? "" : neutralised(String(value));
  return /[",\r\n]/.test(s) || s !== s.trim() ? `"${s.replaceAll('"', '""')}"` : s;
};

export type CsvRow = readonly (string | number | boolean | null | undefined)[];
export const csvLine = (row: CsvRow): string => `${row.map(cell).join(",")}\r\n`;

export const toCsv = (headers: string[], rows: CsvRow[]): string => [headers, ...rows].map(csvLine).join("");
