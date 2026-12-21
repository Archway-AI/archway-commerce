// node scripts/verify/chaos/run.ts <scenario id> --out <dir> --toxiproxy <binary>   (DATABASE_URL: a commerce_t_ database on a loopback server)
// One chaos scenario in its own world (fixture.ts), with a hard budget. Prints one line "CHAOS <id>: PASS|FAIL ..." and writes <out>/<id>/result.json.
// Exit codes (verdict.ts): 0 every invariant held and the fault was witnessed; 1 a check failed, or the product broke while the fault was in place
// (a finding); 2 usage or a refusal (a live Stripe key in the environment or a .env); 3 the scenario could not run (Toxiproxy, the engine or setup
// failed, or the fault did not demonstrably fire): the verify CLI reports 3 as skipped, which makes the run incomplete, never a pass.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { liveKeyRefusal } from "../cli.ts";
import { redact } from "../safety.ts";
import { Fixture } from "./fixture.ts";
import { SCENARIOS } from "./scenarios.ts";
import { errorVerdict, EXIT, scenarioVerdict } from "./verdict.ts";

// The same refusal as the verify CLI's, for a scenario run on its own.
const refusal = liveKeyRefusal(process.env);
if (refusal) { console.error(refusal); process.exit(2); }

const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string" }, toxiproxy: { type: "string" } } });
const scenario = SCENARIOS.find((s) => s.id === positionals[0]);
if (!scenario || !values.out || !values.toxiproxy) {
  console.error(`usage: node scripts/verify/chaos/run.ts <${SCENARIOS.map((s) => s.id).join("|")}> --out <dir> --toxiproxy <binary>`);
  process.exit(2);
}
const dir = join(values.out, scenario.id);
mkdirSync(dir, { recursive: true });
const write = (result: object) => writeFileSync(join(dir, "result.json"), redact(JSON.stringify({ id: scenario.id, summary: scenario.summary, ...result }, null, 2)) + "\n");

let fixture: Fixture | undefined;
let stopping = false;
const stop = async (code: number) => {
  if (stopping) return;
  stopping = true;
  await fixture?.stop().catch(() => {});
  process.exit(code);
};
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { console.error(`CHAOS ${scenario.id}: ${signal}, stopping the engine, stand-in and Toxiproxy`); void stop(130); });
const budget = setTimeout(() => {
  console.log(`CHAOS ${scenario.id}: FAIL budget of ${scenario.budgetMs / 1000} s exceeded (a hang somewhere: see ${dir}/engine.log)`);
  write({ status: "fail", reason: "budget exceeded" });
  void stop(EXIT.fail);
}, scenario.budgetMs);

try {
  fixture = await Fixture.start({ dbUrl: process.env.DATABASE_URL ?? "", dir, bin: values.toxiproxy });
} catch (error) {
  const reason = redact((error as Error).message);
  console.log(`CHAOS ${scenario.id}: CANNOT RUN ${reason}`);
  write({ status: "cannot-run", reason });
  clearTimeout(budget);
  await stop(EXIT.cannotRun);
}
const started = Date.now();
let code: number = EXIT.pass;
const label = { pass: "PASS", fail: "FAIL", "cannot-run": "CANNOT RUN" } as const;
try {
  const { checks, witness, measured } = await scenario.run(fixture!);
  for (const c of checks) console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}: ${redact(c.detail)}`);
  console.log(`  ${witness.fired ? "ok  " : "NONE"} fault witness: ${redact(witness.detail)}`);
  const verdict = scenarioVerdict(checks, witness);
  code = verdict.exit;
  console.log(`CHAOS ${scenario.id}: ${label[verdict.status]} in ${((Date.now() - started) / 1000).toFixed(1)} s ${redact(verdict.reason)} ${redact(JSON.stringify(measured))}`);
  write({ status: verdict.status, reason: verdict.reason, durationMs: Date.now() - started, checks, witness, measured });
} catch (error) {
  // Before the fault (SetupError): the scenario could not run. After it: the product broke while the fault was in place, a finding.
  const verdict = errorVerdict(error);
  const reason = redact(verdict.reason);
  console.log(`CHAOS ${scenario.id}: ${label[verdict.status]} ${reason}`);
  write({ status: verdict.status, reason });
  code = verdict.exit;
}
clearTimeout(budget);
await stop(code);
