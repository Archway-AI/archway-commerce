// The subtotal differential, many seeds, against a checkout of m1/v1 (IMPSUB4).
//
//   DATABASE_URL=... node scripts/subtotal-differential/run.ts --base <m1/v1 checkout> --seeds 1-40 [--count 24] [--record 1,2,3]
//
// For each seed it imports the generated cases (cases.ts) three ways: with m1/v1's code, read by m1/v1's code; with m1/v1's code, read by this
// tree's code (an order imported before the upgrade); with this tree's code, read by it. It checks every money field of each against m1/v1's
// (compare.ts), and that both imports stored the same order row and lines. --record writes m1/v1's figures and histories of those seeds as the
// fixtures differential.test.ts reads in CI, where no m1/v1 checkout is at hand. The m1/v1 checkout needs node_modules (a link to this tree's).
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { generate, type Case, type Currency } from "./cases.ts";
import { compareShown, compareStored, type Finding } from "./compare.ts";
import { importCases, loaderOf, readShown } from "./tree.ts";
import { casesHash, FIXTURES } from "./fixtures.ts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ""), process.argv[i + 1]);
const baseDir = args.get("base");
if (!baseDir || !process.env.DATABASE_URL) {
  console.error("usage: DATABASE_URL=... node scripts/subtotal-differential/run.ts --base <m1/v1 checkout> --seeds 1-40 [--count 24] [--record 1,2,3]");
  process.exit(2);
}
const [from, to] = (args.get("seeds") ?? "1-10").split("-").map(Number);
const count = Number(args.get("count") ?? 24);
const record = new Set((args.get("record") ?? "").split(",").filter(Boolean).map(Number));
const base = loaderOf(baseDir);
const head = loaderOf(fileURLToPath(new URL("../../", import.meta.url)));

const coverage = new Map<string, number>();
const count1 = (key: string) => coverage.set(key, (coverage.get(key) ?? 0) + 1);
function cover(c: Case) {
  const e = c.emission;
  const o = c.order;
  count1(`route ${e.route}`);
  count1(o.taxesIncluded ? "tax included" : "tax added");
  count1(o.refunds.length ? "line refund" : o.goodwill > 0n ? "amount-only refund" : "no refund");
  count1(`shipping lines ${o.shipping.length}`);
  count1(`shipping discount ${o.shipping.some((s) => s.discount > 0n) ? (o.shipping.every((s) => s.discount === s.price) ? "free" : "partial") : "none"}`);
  count1(`line discount ${o.lines.some((l) => l.discount > 0n) ? "yes" : "no"}`);
  count1(`currency ${o.currency}`);
  if (c.pair) count1("ambiguous pair member");
  if (e.route === "csv") {
    count1(e.synthetic ? "csv synthetic.ts header" : "csv Shopify header");
    for (const k of ["subtotal", "shippingMethod", "lineDiscount", "taxColumns", "shippingAfterDiscount"] as const) count1(`csv ${k} ${e[k]}`);
  }
  if (e.route === "bulk") {
    count1(`bulk layout ${e.layout}`);
    count1(`bulk subtotalPriceSet ${e.subtotal}`);
    count1(`bulk shipping after discount ${e.shippingAfterDiscount}`);
    if (e.layout !== "none") for (const l of e.lines) count1(`bulk shipping line ${l}`);
  }
  if (e.route === "api") {
    count1(`api shippingLines ${e.shippingLines}`);
    count1(`api subtotalMinor ${e.subtotal}`);
    count1(`api line discounts ${e.lineDiscounts}`);
    count1(`api taxesIncluded ${e.taxesIncluded}`);
  }
}

const findings: (Finding & { seed: number })[] = [];
let orders = 0;
for (let seed = from; seed <= to; seed++) {
  const cases = generate(seed, count);
  const fixture: Record<string, unknown> = {};
  for (const currency of ["USD", "JPY"] as Currency[]) {
    const group = cases.filter((c) => c.order.currency === currency);
    if (!group.length) continue;
    const tag = `dif${seed}${currency.toLowerCase()}`;
    const b = await importCases(base, currency, group, `${tag}b`, false);
    let asBase, asOld;
    try {
      asBase = await readShown(base, b.url, b.orgId);
      asOld = await readShown(head, b.url, b.orgId);
    } finally {
      await b.done();
    }
    const h = await importCases(head, currency, group, `${tag}h`, true);
    let asHead;
    try {
      asHead = await readShown(head, h.url, h.orgId);
    } finally {
      await h.done();
    }
    for (const c of group) {
      const name = `#${c.order.n}`;
      if (!asBase[name] || !asHead[name] || !asOld[name]) throw new Error(`seed ${seed}: ${name} was not imported by both`);
      cover(c);
      orders++;
      findings.push(...[
        ...compareShown(c, asBase[name].shown, asHead[name].shown, "imported and read by the head"),
        ...compareShown(c, asBase[name].shown, asOld[name].shown, "imported by m1/v1, read by the head"),
        ...compareStored(c, asBase[name].stored, asHead[name].stored),
      ].map((f) => ({ ...f, seed })));
      fixture[name] = { shown: asBase[name].shown, history: asBase[name].history, stored: asBase[name].stored };
    }
  }
  if (record.has(seed)) {
    mkdirSync(FIXTURES, { recursive: true });
    // One order a line, so a rerecorded fixture's diff names the orders that changed.
    const lines = Object.entries(fixture).map(([name, figures]) => `  ${JSON.stringify(name)}: ${JSON.stringify(figures)}`);
    writeFileSync(`${FIXTURES}seed-${seed}.json`, `{"seed": ${seed}, "count": ${count}, "cases": "${casesHash(cases)}", "orders": {\n${lines.join(",\n")}\n}}\n`);
  }
  console.error(`seed ${seed}: ${cases.length} orders, ${findings.filter((f) => f.seed === seed).length} findings`);
}

console.log(JSON.stringify({ seeds: `${from}-${to}`, orders, findings: findings.length, coverage: Object.fromEntries([...coverage].sort()) }, null, 1));
for (const f of findings) console.log(JSON.stringify(f));
process.exit(findings.length ? 1 : 0);
