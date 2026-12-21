import assert from "node:assert/strict";
import { NOTIFICATION_CATALOGUE } from "./catalogue.ts";
import { renderLiquidTemplate as after } from "./liquid.ts";
import { sampleContextFor } from "./samples.ts";

const baselinePath = process.argv[2];
if (!baselinePath) {
  throw new Error(
    "Provide a baseline module alongside this benchmark. Run these commands from the repository root.\n" +
    "git show <base>:src/notifications/liquid.ts > src/notifications/liquid.before.ts\n" +
    "node src/notifications/liquid.bench.ts ./liquid.before.ts",
  );
}
const { renderLiquidTemplate: before }: typeof import("./liquid.ts") = await import(baselinePath);
const spec = NOTIFICATION_CATALOGUE.order_confirmation;
const template = { subject: spec.defaultSubject, body: spec.defaultBody, text: spec.defaultText };
const contexts = ["USD", "JPY"].map((currency, i) => sampleContextFor("order_confirmation", { currency, name: `Shop ${i}` }));
const inputs = Array.from({ length: 500 }, (_, i) => ({ ...contexts[i % 2], name: `#${i}` }));
const expected = inputs.map(ctx => before(template, ctx));
assert.deepEqual(inputs.map(ctx => after(template, ctx)), expected);

function measure(render: typeof after) {
  const start = performance.now();
  const results = inputs.map(ctx => render(template, ctx));
  const elapsed = performance.now() - start;
  assert.deepEqual(results, expected);
  return elapsed;
}

const baseline: number[] = [];
const cached: number[] = [];
for (let i = 0; i < 7; i++) {
  if (i % 2 === 0) baseline.push(measure(before));
  cached.push(measure(after));
  if (i % 2 !== 0) baseline.push(measure(before));
}
const median = (times: number[]) => times.toSorted((a, b) => a - b)[Math.floor(times.length / 2)];
console.log(JSON.stringify({
  rendersPerBatch: inputs.length, baseline, cached,
  beforeMs: median(baseline), afterMs: median(cached), speedup: median(baseline) / median(cached),
}, null, 2));
