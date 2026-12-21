// Checks a finished run against load/budgets.json. Usage: node load/check.ts <result name>   (reads load/results/<name>.json). Exit 1 when a budget breaks.
import { readFileSync } from "node:fs";
import { budgetFailures } from "./budgets.ts";
import type { Budgets, Results } from "./budgets.ts";

const name = process.argv[2];
if (!name) throw new Error("usage: node load/check.ts <result name>");
const read = <T>(file: string) => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8")) as T;
const results = read<Results>(`./results/${name}.json`);
const failures = budgetFailures(read<Budgets>("./budgets.json"), results);
console.log(failures.length ? `${name}: ${failures.length} budget(s) broken\n${failures.map((f) => `  ${f}`).join("\n")}` : `${name}: all budgets hold (${Object.keys(read<Budgets>("./budgets.json").scenarios).length} scenarios)`);
process.exitCode = failures.length ? 1 : 0;
