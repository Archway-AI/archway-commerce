// Mutation run of the money planner (LEDGER-DESIGN v3.2, 7.3, run on the TypeScript port): each of the model's 24 planner mutations
// (ledger-v32-mutation/mutate.mjs) is applied to a scratch copy of src/money, and the money tests run on it, the database ones with
// the SQL rules of db/0723. A mutation is caught when a test fails; the report names the first kind of failure that caught it.
// Usage: DATABASE_URL=... node scripts/money-mutate.ts [--out <dir>] [M1 M2 ...]   (exit code 1 when a mutation is not caught or an anchor is missing)
// --out keeps each mutation's test output as <dir>/<M>.txt.
// M25 on mutate the review fixes of PR #54. An edit of db/0723 is made to a scratch copy in src/money-mutant/, which the tests' templates
// read in place of the tracked file (TEST_MIGRATION_OVERRIDE, scripts/lib/test-templates.ts; the template is keyed on the text, so the
// tests build one with the mutated rules). The tracked db/0723 is only read, so a run killed at any point leaves it unchanged. Stale
// templates are dropped at the end.
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dropStaleTemplates } from "./lib/test-templates.ts";

type Edit = [file: string, from: string, to: string];
const L = "ledger.ts", A = "append.ts", SQL = "db/0947_money_ledger_step2_prep.sql";
// The anchors are the model's, re-anchored where the port's text differs (types, non-null assertions). M9 changes the append, where
// replay is decided: in memory (ledger.ts) and on the database (append.ts).
const MUTATIONS: [string, Edit[]][] = [
  ["M1 scope release ignores floor give-backs", [[L, "f.kept - max(0n, f.paid + f.open - (f.R - f.C) - f.F)", "f.kept - max(0n, f.paid + f.open - (f.R - f.C))"]]],
  ["M2 failed_leg concession loses its scope", [[L, "concession_reason: reason, scope_seq: opt.scope, replay_key: `conc:${key}:${l.line ?? \"shipping\"}` }", "concession_reason: reason, replay_key: `conc:${key}:${l.line ?? \"shipping\"}` }"]]],
  ["M3 Commerce refunds are never refused on an engine bucket", [[L, "if (strict && unlined && leg.amount - x > remNet) refuse", "if (false && unlined && leg.amount - x > remNet) refuse"]]],
  ["M4 a Commerce command breaking P2 is flagged, not refused", [[L, "const fail = (rule: string, msg: string): void => { if (commerce) refuse(rule, msg);", "const fail = (rule: string, msg: string): void => {"]]],
  ["M5 stripe_tax_due opens only on a group with tax-bearing cash and no stripe_tax entry", [[L, "if (d.stripeTax !== d.cashTax && !open(\"stripe_tax_due\") && !open(\"stripe_tax_refused\")) flags.push", "if (d.stripeTax !== d.cashTax && r.entries.some((e) => bookOf(e.kind) === \"cash\" && taxOf(e) !== 0n) && !r.entries.some((e) => e.kind === \"stripe_tax\") && !open(\"stripe_tax_due\") && !open(\"stripe_tax_refused\")) flags.push"]]],
  ["M6 stripe tax flags never close", [[L, "if (d.stripeTax === d.cashTax) for (const rule of", "if (false) for (const rule of"]]],
  ["M7 a booking beyond its reservation books only the reserved amount", [[L, "if (booked > reservedAmt) cells.push", "if (false) cells.push"]]],
  ["M8 floor and scope give-backs take the oldest concession first", [[L, ".filter(([, a]) => a > 0n).sort((a, b) => b[0].seq - a[0].seq);", ".filter(([, a]) => a > 0n).sort((a, b) => a[0].seq - b[0].seq);"]]],
  ["M9 replay decided from entries only", [
    [L, "if (o.commands.has(cmd.key)) {\n    if (o.commands.get(cmd.key)!.command_hash !== hash)", "if (o.entries.some((e) => e.group_key === cmd.key)) {\n    if (o.entries.find((e) => e.group_key === cmd.key)!.command_hash !== hash)"],
    [A, "\"select command_hash from base.cm__money_commands where org_id = $1 and order_id = $2 and group_key = $3\"", "\"select command_hash from base.cm__order_money_entries where org_id = $1 and order_id = $2 and group_key = $3 limit 1\""]]],
  ["M10 an unreserve takes the booking's source, not its reserve's", [[L, "const own: Draft[] = res.map((x) => reverseOf(x));\n        const cells", "const own: Draft[] = res.map((x) => reverseOf(x, { source_kind: \"refund\", source_id: cmd.refundId }));\n        const cells"]]],
  ["M11 outside facts are refused on an engine bucket", [[L, "planner.legTaxes(d0, byPayment, T, lineIds, selected, !outside, creditCash > targetCash)", "planner.legTaxes(d0, byPayment, T, lineIds, selected, true, creditCash > targetCash)"]]],
  ["M12 no kept-sale lowering on a booked refund", [[L, "own.push(...cells, ...keptLowering(header, prior, cells, cmd.refundId));", "own.push(...cells);"]]],
  ["M13 floor_line give-back removed, floor_order kept", [[L, "if (need <= 0n) break; const t = min(open, need);\n      add({ kind: \"concession_return\", target: tgt", "if (true) break; const t = min(open, need);\n      add({ kind: \"concession_return\", target: tgt"]]],
  ["M14 a booking beyond its reservation puts the concession in a new scope", [[L, "r = compose(header, prior, \"refund_booking\", cmd.key, own, { reason: \"outside_refund\", scope: cmd.scope });", "r = compose(header, prior, \"refund_booking\", cmd.key, own, { reason: \"outside_refund\", scope: prior.length + 1 });"]]],
  ["M15 the goodwill part of a refund carries tax", [[L, "const creditCash = min(cash, creditAfterL);", "const creditCash = creditAfterL > 0n ? creditAfterL : 0n;"]]],
  ["M16 an engine leg's tax part is 10 short of the bucket rule", [[L, "out[i] = x; left -= x;", "out[i] = x > 10n ? x - 10n : x; left -= out[i];"]]],
  ["M17 a failed leg gets a goodwill concession, not failed_leg", [[L, "{ reason: failedLines.length ? \"failed_leg\" : \"goodwill\", failedLines, scope: cmd.scope }", "{ reason: \"goodwill\", failedLines, scope: cmd.scope }"]]],
  ["M18 a refund that fails after success also reverses return_credit", [[L, "const units = prior.filter((u) => u.kind === \"units_refunded\" && u.source_id === cmd.refundId", "const units = prior.filter((u) => (u.kind === \"units_refunded\" && u.source_id === cmd.refundId || u.kind === \"return_credit\")"]]],
  ["M19 a shop-money reversal recomputes its share", [[L, "else if (e0.reverses_seq != null) { const x = bySeq.get(e0.reverses_seq)!; e = { ...e0, shop_run, shop_amount_minor: -x.shop_amount_minor!, shop_tax_minor: -x.shop_tax_minor! }; }", "else if (false) {}"]]],
  ["M20 dispute groups skip the scope release", [[L, "for (const s of [...new Set(restEntries.filter((e) => e.scope_seq != null).map((e) => e.scope_seq))]) {", "for (const s of kind === \"dispute\" ? [] : [...new Set(restEntries.filter((e) => e.scope_seq != null).map((e) => e.scope_seq))]) {"]]],
  ["M21 the tax part of a credit refund is 10 short", [[L, "const T = min(creditCash, creditCash === creditAfterL ? availableTax\n            : knownTax + taxShare(availableTax - knownTax, creditCash - knownCash, creditAfterL - knownCash));", "const T0 = min(creditCash, creditCash === creditAfterL ? availableTax\n            : knownTax + taxShare(availableTax - knownTax, creditCash - knownCash, creditAfterL - knownCash));\n          const T = T0 >= 10n ? T0 - 10n : T0;"]]],
  ["M22 Commerce refunds are never refused for goodwill beyond G", [[L, "if (issued > opt.G) refuse(\"goodwill_exceeded\"", "if (false) refuse(\"goodwill_exceeded\""]]],
  ["M23 a write_off group issues nothing", [[L, "let issued = kind === \"write_off\" ? max(0n, dL + dRest)", "let issued = kind === \"write_off\" ? 0n"]]],
  ["M24 floor give-backs newest first regardless of reservations", [
    [L, "for (const [c, open] of pendingFirst(cur(), openConcessions(cur(), (c) => c.target === tgt && c.line_id === line))) {", "for (const [c, open] of openConcessions(cur(), (c) => c.target === tgt && c.line_id === line)) {"],
    [L, "for (const [c, open] of pendingFirst(cur(), openConcessions(cur(), (c) => c.target === \"order\"))) {", "for (const [c, open] of openConcessions(cur(), (c) => c.target === \"order\")) {"]]],
  // PR #54 review fixes: each removes one new check or rule.
  ["M25 P1a reads only orders with an entry", [[SQL, "\n       or exists (select 1 from base.cm__money_commands m where m.org_id = o.org_id and m.order_id = o.id))", ")"]]],
  ["M26 P1d excuses any remainder a return cell names", [[SQL, "\n                       and m.quantity - m.q <= rc.units and m.v - m.a <= rc.credit))", "))"]]],
  ["M27 P3_mirror ignores the destination", [[SQL, "r.stripe_refundable, r.destination, r.destination_ref,", "r.stripe_refundable, r.destination_ref,"], [SQL, "x.stripe_refundable, x.destination, x.destination_ref,", "x.stripe_refundable, x.destination_ref,"]]],
  ["M28 P11 ignores the import source", [[SQL, "where not t.imported and o.source is null and", "where not t.imported and"]]],
  ["M29 append takes no order lock", [[A, "where org_id = $1 and id = $2 for no key update\"", "where org_id = $1 and id = $2\""]]],
  ["M30 the command hash keeps member order", [[L, "Object.fromEntries(Object.keys(v).sort().flatMap(", "Object.fromEntries(Object.keys(v).flatMap("]]],
  ["M31 refunded units take a floor share, not the cumulative difference", [[L, "const part = (x: bigint) => ps.reduce((s, p) => s + cumShare(x, p, qty) - cumShare(x, p - 1n, qty), 0n);", "const part = (x: bigint) => (x * BigInt(ps.length)) / max(1n, qty);"]]],
  ["M32 the refund legs allocate over the targets' full amounts", [[L, "const parts = allocate(amount, open).map((x, k) => min(ceiling[k], max(floor[k], x)));", "const parts = allocate(amount, gross);"]]],
  ["M33 append reads no import marker", [[A, "imported: o.source != null,", "imported: false,"]]],
  ["M34 shipping tax in a tax-inclusive order is not refused", [[L, "if (header.taxesIncluded && tax !== 0n) refuse(", "if (false && tax !== 0n) refuse("]]],
  ["M35 allocate accepts a negative amount", [[L, "if (amount < 0n || weights.some((w) => w < 0n) || (amount > 0n && !weights.length)) refuse(", "if (amount > 0n && !weights.length) refuse("]]],
  // LEDGERFIX2: each removes one fix of the final round.
  ["M36 a taxed unit shares the gross, not net and tax apart", [[L, "return { amount: part(net) + t + i, tax: t, incl: i }; };", "return { amount: part(net + tax + incl), tax: t, incl: i }; };"]]],
  ["M37 P1d compares the gross units_refunded amount with the net refund line", [[SQL, "coalesce(-sum(u.amount_minor - u.tax_minor - u.included_tax_minor), 0) as a", "coalesce(-sum(u.amount_minor), 0) as a"]]],
  ["M38 units are valued on the sold quantity, not the quantity an edit left", [[L, "if (BASE_KINDS.has(e.kind!)) {", "if (BASE_KINDS.has(e.kind!) && e.quantity > 0n) {"]]],
  ["M39 a reversal frees the last positions taken, not the ones it consumed", [[L, "if (ps) { taken = taken.filter((p) => !ps.includes(p)); by.delete(e.reverses_seq); }", "if (ps) { taken = taken.slice(0, taken.length - ps.length); by.delete(e.reverses_seq); }"]]],
  ["M40 P1d checks each refund's claims apart, not the line's together", [[SQL, "from m\ngroup by m.org_id, m.order_id, m.order_line_id\nhaving", "from m where false\ngroup by m.org_id, m.order_id, m.order_line_id\nhaving"]]],
  ["M41 P1d accepts a negative claimed remainder", [[SQL, "or (m.q < m.quantity and m.v - m.a >= 0\n", "or (m.q < m.quantity\n"]]],
  ["M42 a shipping edit drops incl instead of refusing it", [[L, "if (!header.taxesIncluded && incl !== 0n) refuse(", "if (false && incl !== 0n) refuse("]]],
  ["M43 allocate returns nothing for a positive amount over no recipients", [[L, " || (amount > 0n && !weights.length)) refuse(", ") refuse("]]],
  ["M44 append reads no total for a placement with no line", [[A, "const placed = sales.length > 0 || (await tx.query(", "const placed = sales.length > 0 && (await tx.query("]]],
  ["M45 each leg floors its own part of the targets", [[L, "const targetCash = min(cash, sum(tg, (t) => t.amount));", "const targetCash = sum(legs, (l) => (min(cash, sum(tg, (t) => t.amount)) * l.amount) / max(1n, cash));"]]],
  ["M46 append locks the order FOR UPDATE", [[A, "where org_id = $1 and id = $2 for no key update\"", "where org_id = $1 and id = $2 for update\""]]],
  ["M47 P3_mirror ignores stripe_refundable", [[SQL, "r.stripe_refundable, r.destination, r.destination_ref,", "r.destination, r.destination_ref,"], [SQL, "x.stripe_refundable, x.destination, x.destination_ref,", "x.destination, x.destination_ref,"]]],
  ["M48 P3_mirror ignores destination_ref", [[SQL, "r.stripe_refundable, r.destination, r.destination_ref,", "r.stripe_refundable, r.destination,"], [SQL, "x.stripe_refundable, x.destination, x.destination_ref,", "x.stripe_refundable, x.destination,"]]],
  ["M49 P3_mirror ignores request_id", [[SQL, "r.return_generation, r.request_id, r.base_request_id,", "r.return_generation, r.base_request_id,"], [SQL, "x.return_generation, x.request_id, x.base_request_id,", "x.return_generation, x.base_request_id,"]]],
  ["M50 P3_mirror ignores base_request_id", [[SQL, "r.return_generation, r.request_id, r.base_request_id,", "r.return_generation, r.request_id,"], [SQL, "x.return_generation, x.request_id, x.base_request_id,", "x.return_generation, x.request_id,"]]],
  ["M51 a negative amount is not refused", [[L, "if (negative) refuse(\"negative_amount\"", "if (false) refuse(\"negative_amount\""]]],
  ["M52 a zero-total order converts by its zero total", [[L, "if (x === 0n) return 0n;\n  if (header.total != null && header.total !== 0n) return divRound(x * header.shopTotal!, header.total);", "if (header.total != null) return divRound(x * header.shopTotal!, header.total);"]]],
  ["M53 the command hash keeps a null member apart from an omitted one", [[L, "return x == null ? [] : [[k, canonical(x)]];", "return x === undefined ? [] : [[k, canonical(x)]];"]]],
  // LEDGERFIX3: each removes one new P1d check.
  ["M54 P1d ignores the cash booked on the line", [[SQL, " and m.amount_minor + m.t = coalesce(cs.cash, 0)", ""]]],
  ["M55 P1d counts claims against every return of the line, not the named ones", [[SQL, "where k.units > r.units or k.value > r.credit", "where false"]]],
  ["M56 P1d reads the paid amount as the units' value", [[SQL, "case when l.subtotal_minor = 0 and l.amount_minor > 0 then l.amount_minor else l.subtotal_minor end as v", "l.amount_minor as v"]]],
  ["M57 P1d lets the paid amount exceed the units' value", [[SQL, " and m.amount_minor <= m.v\n", "\n"]]],
  // Step 2A entry conditions (db/0947): each removes one new planner or SQL check.
  ["M58 zero-total market order silently books 0 shop amount instead of converting", [[L, "if (header.exchangeRate != null) return toShopMinor(x, parseRate(header.exchangeRate), exponentsOf(header.currency, header.shopCurrency!));", "if (header.exchangeRate != null) return 0n;"]]],
  ["M59 zero-total market order skips refusal when rate and anchor are both missing", [[L, "refuse(\"shop_rate_required\", `zero-total market order ${header.orderId} (${header.currency}/${header.shopCurrency}) needs an exchangeRate or shopTotal to book non-zero entries`);", "/* skipped */"]]],
  ["M60 cancel and tax_refused succeed before placement", [
    [L, "if (header.total === undefined && !prior.some((e) => e.kind === \"sale\")) refuse(\"placement_required\", \"tax_refused requires a prior placement", "if (false) refuse(\"placement_required\", \"tax_refused requires a prior placement"],
    [L, "if (header.total === undefined && !prior.some((e) => e.kind === \"sale\")) refuse(\"placement_required\", \"cancel requires a prior placement", "if (false) refuse(\"placement_required\", \"cancel requires a prior placement"]]],
  ["M61 fromReturns counts return claims by cash instead of claimed quantity", [[L, "const avail = max(0n, units - claimed);", "const avail = max(0n, units - (amount > 0n ? (returnBalance(line, id)!.used * units) / amount : 0n));"]]],
  ["M62 cm_ome_quantity omits return-tied reserve/unreserve/refund cells", [[SQL, "    OR (kind IN ('reserve','unreserve','refund') AND return_id IS NOT NULL)))) NOT VALID;", "    )))) NOT VALID;"]]],
  ["M63 P1d drops per-return unit overclaim accounting (condition 8)", [[SQL, "from rq\ngroup by rq.org_id, rq.order_id, rq.line_id, rq.return_id", "from rq where false\ngroup by rq.org_id, rq.order_id, rq.line_id, rq.return_id"]]],
  ["M64 P1b_edit_entry_without_edit disabled", [[SQL, "where e.kind = 'edit_change' and e.source_kind = 'edit'", "where false and e.kind = 'edit_change' and e.source_kind = 'edit'"]]],
  ["M65 P1c_refund_cells_without_refund disabled", [[SQL, "where e.kind = 'refund' and e.source_kind = 'refund'", "where false and e.kind = 'refund' and e.source_kind = 'refund'"]]],
  ["M66 P1e_payment_entry_without_txn disabled", [[SQL, "where e.kind = 'payment' and e.source_kind = 'payment_txn'", "where false and e.kind = 'payment' and e.source_kind = 'payment_txn'"]]],
  ["M67 target-only refund skips P4_return_units check", [[L, "if (qty > avail) refuse(\"P4_return_units\"", "if (false && qty > avail) refuse(\"P4_return_units\""]]],
  ["M68 append drops persisted shop conversion metadata on cm__money_commands", [[A, "const persistedRate = p.header?.shopRateFromCommand ? (p.header.exchangeRate ?? null) : null;\n  const persistedAnchor = p.header?.shopAnchor ?? null;", "const persistedRate = null;\n  const persistedAnchor = null;"]]],
];

const root = new URL("../", import.meta.url).pathname;
const scratch = `${root}src/money-mutant/`;
const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
const outDir = outAt >= 0 ? args.splice(outAt, 2)[1] : null;
const only = args;
let failures = 0;
const lines: string[] = [];
const sqlName = SQL.slice("db/".length);
const pathOf = (file: string) => scratch + (file === SQL ? sqlName : file);
try {
for (const [name, edits] of MUTATIONS) {
  if (only.length && !only.includes(name.split(" ")[0])) continue;
  rmSync(scratch, { recursive: true, force: true });
  cpSync(`${root}src/money/`, scratch, { recursive: true });
  copyFileSync(root + SQL, pathOf(SQL));
  const missing = edits.filter(([file, from]) => readFileSync(pathOf(file), "utf8").split(from).length !== 2);
  if (missing.length) { failures++; lines.push(`MISSING ANCHOR  ${name}: ${missing.map(([f, from]) => `${f}: ${from.slice(0, 60)}`).join("; ")}`); continue; }
  for (const [file, from, to] of edits) writeFileSync(pathOf(file), readFileSync(pathOf(file), "utf8").replace(from, () => to));
  const env = { ...process.env, TEST_MIGRATION_OVERRIDE: `${sqlName}=${pathOf(SQL)}` };
  const run = spawnSync(process.execPath, ["--test", `${scratch}ledger.test.ts`, `${scratch}ledger-db.test.ts`], { encoding: "utf8", env, maxBuffer: 256 << 20 });
  const out = run.stdout + run.stderr;
  const failed = [...out.matchAll(/^\s*✖ (.+?) \(\d/gm)].map((m) => m[1]);
  if (outDir) writeFileSync(`${outDir}/${name.split(" ")[0]}.txt`, out);
  // What caught it, in the design's order: a SQL rule row at a group boundary of a correct case, a table constraint refusing the
  // planner's entries, a refusal (a correct command refused, or a refusal case accepted), the command-row primary key, the rest.
  const chunks = out.split("AssertionError").slice(1);
  const ruleRows = [...new Set(chunks.filter((c) => /^[^\n]*no rule row/.test(c)).flatMap((c) => [...c.matchAll(/rule: '([A-Za-z0-9_]+)'/g)].map((m) => m[1])))];
  const constraints = [...new Set([...out.matchAll(/violates (?:check|unique|foreign key) constraint \\?"([a-z0-9_]+)\\?"/g)].map((m) => m[1]))];
  // Otherwise name the failing case tests (leaf names, not the suites that hold them).
  const suites = new Set(["failing tests:", "correct sequences", "faulty inputs", "model cases through the database: correct sequences", "model cases through the database: faulty inputs"]);
  const cases = [...new Set(failed.filter((f) => !suites.has(f)))];
  const kind = ruleRows.length ? `SQL rule rows: ${ruleRows.join(", ")}`
    : constraints.length ? `constraint: ${constraints.join(", ")}`
    : cases.length ? `case checks: ${cases.slice(0, 2).join(" | ")}` : "";
  if (!failed.length) failures++;
  lines.push(`${failed.length ? "CAUGHT" : "MISSED"}  ${name}  (${failed.length} failing tests)${kind ? ` — ${kind}` : ""}`);
  console.error(lines.at(-1));
}
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
if (process.env.DATABASE_URL) await dropStaleTemplates(process.env.DATABASE_URL);
console.log(lines.join("\n"));
console.log(`${lines.filter((l) => l.startsWith("CAUGHT")).length} of ${lines.length} mutations caught`);
process.exitCode = failures ? 1 : 0;
