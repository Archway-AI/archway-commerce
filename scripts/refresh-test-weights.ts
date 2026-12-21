// Run from the repo root with all timing JSON files from a single CI run.
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { DEFAULT_PATTERNS, timingWeights } from "./lib/test-run.ts";

const paths = globSync(DEFAULT_PATTERNS).map(path => path.replaceAll("\\", "/")).sort();
const reports = process.argv.slice(2).map(file => JSON.parse(readFileSync(file, "utf8")).files);
const weights = timingWeights(paths, reports);
writeFileSync(new URL("./lib/test-weights.json", import.meta.url), JSON.stringify(weights, null, 2) + "\n");
console.log(`Measured ${paths.length} files, saved ${Object.keys(weights).length} slow-file weights.`);
