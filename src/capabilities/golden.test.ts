// The capability tables today's code serves must equal the committed golden (CAPREG1-DESIGN.md section 7). A unit that may change them regenerates it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compact, format, registryTables } from "../../scripts/dump-registry-tables.ts";

const GOLDEN = new URL("./golden/tables.json", import.meta.url);
const REGENERATE = "node scripts/dump-registry-tables.ts > src/capabilities/golden/tables.json";

/** `section key` to the entry's value on one line; a list section has its values as keys. */
function entries(tables: Record<string, unknown>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, section] of Object.entries(tables)) {
    if (Array.isArray(section)) for (const v of section) out.set(`${name} ${compact(v)}`, "present");
    else for (const [k, v] of Object.entries(section as Record<string, unknown>)) out.set(`${name} ${k}`, compact(v));
  }
  return out;
}

function tableDiff(golden: Record<string, unknown>, live: Record<string, unknown>): string[] {
  const before = entries(golden), after = entries(live);
  const lines: string[] = [];
  for (const key of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const was = before.get(key), now = after.get(key);
    if (was === now) continue;
    if (was !== undefined) lines.push(`- ${key}: ${was}`);
    if (now !== undefined) lines.push(`+ ${key}: ${now}`);
  }
  return lines;
}

test("the live capability tables equal the committed golden", () => {
  const text = readFileSync(GOLDEN, "utf8");
  const live = format(registryTables());
  if (text === live) return;
  const diff = tableDiff(JSON.parse(text), JSON.parse(live));
  assert.fail([
    "The capability tables differ from src/capabilities/golden/tables.json (- golden, + live):",
    ...(diff.length ? diff : ["(no entry differs; the file's formatting does)"]),
    "",
    `Only a unit that is allowed to change these tables may regenerate the golden: ${REGENERATE}`,
  ].join("\n"));
});
