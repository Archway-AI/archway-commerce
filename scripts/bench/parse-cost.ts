// L15: cost of parse + validate per request (the server does both on every request, with no document cache).
import { parse, validate } from "graphql";
import { buildSchema } from "../../src/schema.ts";
import { loadFixtures } from "./lib.ts";
const schema = await buildSchema();
const rows: string[] = [];
for (const f of loadFixtures()) {
  for (let i = 0; i < 50; i++) validate(schema, parse(f.query)); // warm
  const N = 300; const t0 = performance.now();
  for (let i = 0; i < N; i++) { const d = parse(f.query); if (validate(schema, d).length) throw new Error("invalid"); }
  rows.push(`${f.id.padEnd(34)} ${((performance.now() - t0) / N).toFixed(2)} ms`);
}
console.log(rows.join("\n"));
