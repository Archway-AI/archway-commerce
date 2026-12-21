// node scripts/oracle/cli.ts --recompute --export <file.jsonl|file.csv> --out <dir> [--taxes-included yes|no]
//
// Replays every order of a Shopify export through the engine's money functions (recompute.ts) and writes, into --out only:
//   recompute.json  every difference, refusal and skipped order, with the counts and the verdict
//   recompute.md    the same as tables
// There is no default export and no default output: both paths must be given. The output directory must be outside every git work tree
// (scripts/verify/oracle/paths.ts), and new or empty; the files are created there and nowhere else, never over an existing file.
// --taxes-included is required for a CSV export (the CSV does not say) and refused for a bulk export (it does).
// The report holds order names, order ids and amounts only: no customer, address or other value of the export.
//
// Exit codes: 0 pass; 1 fail (a difference, or an order the engine refused) or incomplete (an order skipped, or none recomputed);
//             2 usage error or refusal (a missing path, an output path the guard refuses, an export of a shape the pass does not know).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { outsideGit } from "../verify/oracle/paths.ts";
import { ExportShapeError, loadExport } from "./export.ts";
import { recompute, reportTable } from "./recompute.ts";

export const USAGE = "usage: node scripts/oracle/cli.ts --recompute --export <file.jsonl|file.csv> --out <dir> [--taxes-included yes|no]";
export const REPORT_FILES = ["recompute.json", "recompute.md"] as const;

class Refusal extends Error {}

/** Makes `out` (new, or an existing empty directory, not a symlink, outside git) and returns its real path. Creates no parent. */
export function prepareOut(out: string): string {
  const path = resolve(out);
  const guard = outsideGit(path);
  if (!guard.ok) throw new Refusal(guard.reason);
  if (existsSync(path) || isLink(path)) {
    const st = lstatSync(path);
    if (!st.isDirectory()) throw new Refusal(`refusing to write to ${path}: it is not a directory (a symlink is refused too)`);
    if (readdirSync(path).length) throw new Refusal(`refusing to write to ${path}: it is not empty; each run gets a new output directory`);
  } else {
    if (!existsSync(dirname(path))) throw new Refusal(`refusing to write to ${path}: its parent does not exist, and the pass creates no directory but --out itself`);
    mkdirSync(path);
  }
  return realpathSync(path);
}
const isLink = (p: string) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };

/** Writes one of the report's own files into the output directory: a fixed name, created new (wx refuses an existing file or symlink). */
function writeReport(outReal: string, name: (typeof REPORT_FILES)[number], text: string) {
  const file = join(outReal, name);
  if (dirname(file) !== outReal) throw new Refusal(`${name} would land outside ${outReal}`);
  writeFileSync(file, text, { flag: "wx" });
}

export function recomputeMain(argv: string[]): number {
  let values: { recompute?: boolean; export?: string; out?: string; "taxes-included"?: string; help?: boolean };
  try {
    ({ values } = parseArgs({ args: argv, strict: true, allowPositionals: false, options: {
      recompute: { type: "boolean" }, export: { type: "string" }, out: { type: "string" }, "taxes-included": { type: "string" }, help: { type: "boolean" },
    } }));
  } catch (error) { console.error(`${(error as Error).message}\n${USAGE}`); return 2; }
  if (values.help) { console.log(USAGE); return 0; }
  if (!values.recompute) { console.error(`--recompute is the one mode this tool has; pass it to run\n${USAGE}`); return 2; }
  if (!values.export) { console.error(`--export <file> is required: the pass never reads a default export\n${USAGE}`); return 2; }
  if (!values.out) { console.error(`--out <dir> is required: the pass never writes to a default directory\n${USAGE}`); return 2; }
  const ti = values["taxes-included"];
  if (ti !== undefined && ti !== "yes" && ti !== "no") { console.error(`--taxes-included takes yes or no\n${USAGE}`); return 2; }
  const exportPath = resolve(values.export);
  if (!existsSync(exportPath) || !lstatSync(exportPath).isFile()) { console.error(`--export ${exportPath}: not a file`); return 2; }
  try {
    // Read and check the export before anything is written: a refused export leaves no output directory behind.
    const loaded = loadExport(exportPath, ti === undefined ? {} : { taxesIncluded: ti === "yes" });
    const result = recompute(loaded);
    const sha256 = createHash("sha256").update(readFileSync(exportPath)).digest("hex");
    const outReal = prepareOut(values.out);
    const source = { format: loaded.format, sha256 };
    writeReport(outReal, "recompute.json", `${JSON.stringify({ schema: 1, source, ...result }, null, 2)}\n`);
    writeReport(outReal, "recompute.md", reportTable(result, source));
    const c = result.counts;
    console.log(`recompute: ${result.verdict}: ${c.orders} orders, ${c.recomputed} recomputed, ${c.differences} differences, ${c.refused} refused, ${c.skipped} skipped; report in ${outReal}`);
    return result.verdict === "pass" ? 0 : 1;
  } catch (error) {
    if (error instanceof ExportShapeError || error instanceof Refusal) { console.error(`recompute refused: ${error.message}`); return 2; }
    throw error;
  }
}

if (import.meta.main) process.exit(recomputeMain(process.argv.slice(2)));
