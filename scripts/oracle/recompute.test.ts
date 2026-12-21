// The recompute harness on the SYNTHETIC export (scripts/oracle/synthetic.ts): a clean export passes with no difference, a one-cent difference
// injected into one figure is reported as exactly that one row, and the command line refuses to run without explicit paths and writes only
// into its output directory.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadExport as loadBulkDirectory, shopifyMoney } from "../verify/oracle/model.ts";
import { REPO, scratchBase } from "../verify/oracle/paths.ts";
import { type ExportOrder, loadExport } from "./export.ts";
import { engineFigures, recompute } from "./recompute.ts";
import { writeSynthetic } from "./synthetic.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const scratch = () => mkdtempSync(join(scratchBase(), "oracle-recompute-"));
const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8" });

test("a clean synthetic export passes: every order recomputed, no difference, in both shapes", () => {
  const fx = writeSynthetic(join(scratch(), "fx"));
  const jsonl = recompute(loadExport(fx.jsonl));
  assert.equal(jsonl.verdict, "pass");
  assert.deepEqual([jsonl.counts.orders, jsonl.counts.recomputed, jsonl.differences, jsonl.refused, jsonl.skipped], [7, 7, [], [], []]);
  const csv = recompute(loadExport(fx.csv, { taxesIncluded: false }));
  assert.equal(csv.verdict, "pass");
  assert.deepEqual([csv.counts.recomputed, csv.differences], [4, []]);
});

test("an injected one-cent difference is flagged as exactly one row with its order", () => {
  const tax = recompute(loadExport(writeSynthetic(join(scratch(), "fx"), { order: 9002, field: "tax" }).jsonl));
  assert.equal(tax.verdict, "fail");
  assert.deepEqual(tax.differences, [{ order: "#9002", orderId: "gid://shopify/Order/900009002", currency: "USD", field: "tax", shopify: "529", engine: "528", difference: "-1" }]);
  const total = recompute(loadExport(writeSynthetic(join(scratch(), "fx"), { order: 9004, field: "total" }).csv, { taxesIncluded: false }));
  assert.deepEqual(total.differences.map((d) => [d.order, d.field, d.difference]), [["#9004", "total", "-1"]]);
});

test("the command line writes recompute.json and recompute.md into --out and nowhere else, and exits 1 on a difference", () => {
  const dir = scratch();
  const fx = writeSynthetic(join(dir, "fx"), { order: 9006, field: "total" });
  const before = readdirSync(dir).sort();
  const r = cli("--recompute", "--export", fx.jsonl, "--out", join(dir, "out"));
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(readdirSync(dir).sort(), [...before, "out"].sort());
  assert.deepEqual(readdirSync(join(dir, "out")).sort(), ["recompute.json", "recompute.md"]);
  const report = JSON.parse(readFileSync(join(dir, "out", "recompute.json"), "utf8"));
  assert.deepEqual(report.differences.map((d: { order: string; field: string }) => [d.order, d.field]), [["#9006", "total"]]);
  assert.match(readFileSync(join(dir, "out", "recompute.md"), "utf8"), /\| #9006 \| gid:\/\/shopify\/Order\/900009006 \| total \| 92\.89 \| 92\.88 \| -0\.01 \|/);
  assert.equal(cli("--recompute", "--export", writeSynthetic(join(dir, "clean")).jsonl, "--out", join(dir, "out2")).status, 0);
});

test("--recompute refuses to run without an explicit export and output, and refuses unsafe output paths before writing", () => {
  const dir = scratch();
  const fx = writeSynthetic(join(dir, "fx"));
  const refused = (args: string[], pattern: RegExp) => { const r = cli(...args); assert.equal(r.status, 2, `${args.join(" ")}: ${r.stdout}`); assert.match(r.stderr, pattern); };
  refused(["--recompute", "--out", join(dir, "a")], /--export <file> is required/);
  refused(["--recompute", "--export", fx.jsonl], /--out <dir> is required/);
  refused(["--export", fx.jsonl, "--out", join(dir, "a")], /--recompute/);
  refused(["--recompute", "--export", fx.jsonl, "--out", join(REPO, "tmp-recompute-out")], /repository directory or under it/);
  refused(["--recompute", "--export", fx.jsonl, "--out", join(dir, "missing-parent", "out")], /parent does not exist/);
  refused(["--recompute", "--export", fx.csv, "--out", join(dir, "a")], /--taxes-included yes\|no/);
  refused(["--recompute", "--export", fx.jsonl, "--out", join(dir, "a"), "--taxes-included", "no"], /for a CSV export/);
  mkdirSync(join(dir, "full")); writeFileSync(join(dir, "full", "x"), "");
  refused(["--recompute", "--export", fx.jsonl, "--out", join(dir, "full")], /not empty/);
  assert.deepEqual(readdirSync(dir).sort(), ["full", "fx"]);
  assert.deepEqual(readdirSync(REPO).filter((n) => n.startsWith("tmp-recompute")), []);
});

test("an export of a shape the pass does not know is refused loudly, naming the line, before anything is written", () => {
  const dir = scratch();
  const write = (name: string, text: string) => { writeFileSync(join(dir, name), text); return join(dir, name); };
  const cases: [string, RegExp][] = [
    [write("foo.jsonl", `${JSON.stringify({ id: "gid://shopify/Foo/1", __parentId: "gid://shopify/Order/404" })}\n`), /line 1: Foo names a parent that is not an order/],
    [write("nojson.jsonl", "{not json\n"), /line 1: not JSON/],
    [write("notax.jsonl", `${JSON.stringify({ id: "gid://shopify/Order/1", name: "#1", currencyCode: "USD" })}\n`), /Order\.taxesIncluded is missing/],
    [write("orders.json", "[]"), /reads a bulk export \(\.jsonl\) or the admin orders CSV/],
  ];
  for (const [path, pattern] of cases) {
    const r = cli("--recompute", "--export", path, "--out", join(dir, "out"));
    assert.equal(r.status, 2, path);
    assert.match(r.stderr, pattern);
  }
  const csv = write("cols.csv", "Name,Total\n#1,1.00\n");
  const r = cli("--recompute", "--export", csv, "--out", join(dir, "out"), "--taxes-included", "no");
  assert.equal(r.status, 2);
  assert.match(r.stderr, /lacks the column\(s\) Id, Currency, Shipping, Taxes, Discount Amount/);
  assert.equal(readdirSync(dir).includes("out"), false);
});

test("current_total follows the engine's display rule: a goodwill refund leaves it, an item or shipping refund lowers it", () => {
  // Tax added to prices: two units of 10.00 with 0.80 tax each, shipping 5.00 with 0.40 tax. Total 27.00.
  const order = (refunds: ExportOrder["refunds"]): ExportOrder => ({
    id: "gid://shopify/Order/2", name: "#2", currency: "USD", taxesIncluded: false, unmodelled: [], refunds,
    lines: [{ key: "l1", quantity: 2n, unitMinor: 1000n, discountMinor: 0n, taxMinor: 160n }], shipping: { priceMinor: 500n, discountMinor: 0n, taxMinor: 40n },
    reported: { total: 2700n, tax: 200n, discount: 0n, shipping: 500n, refunded: 0n, currentTotal: null },
  });
  const goodwill = { key: "g", amountMinor: 500n, lines: [], shippingMinor: null };
  const item = { key: "i", amountMinor: 1080n, lines: [{ line: "l1", quantity: 1n }], shippingMinor: null };
  const ship = { key: "s", amountMinor: 540n, lines: [], shippingMinor: 540n };
  const current = (refunds: ExportOrder["refunds"]) => engineFigures(order(refunds)).current_total;
  assert.equal(current([goodwill]), 2700n);
  assert.equal(current([item]), 1620n);
  assert.equal(current([ship]), 2160n);
  assert.equal(current([goodwill, item, ship]), 1080n);
  // Refunded still counts every refund, goodwill included.
  assert.equal(engineFigures(order([goodwill, item, ship])).refunded, 2120n);
});

test("records that are not orders, and children of non-Order parents, are ignored and counted; the orders beside them are still recomputed", () => {
  const dir = scratch();
  const fx = writeSynthetic(join(dir, "fx"));
  const node = "gid://shopify/DiscountAutomaticNode/7";
  const levelId = "gid://shopify/InventoryLevel/123456789?inventory_item_id=987654321";
  const extra = [
    { id: node, automaticDiscount: { __typename: "DiscountAutomaticBasic", title: "Spring" } },
    // A grandchild written before its parent: the reader does not depend on the order of lines.
    { __typename: "DiscountRedeemCode", id: "gid://shopify/DiscountRedeemCode/9", __parentId: "gid://shopify/Metafield/8" },
    { id: "gid://shopify/Metafield/8", __parentId: node, key: "k" },
    { id: "gid://shopify/Foo/1" },
    // Children whose non-Order parents (InventoryItem, InventoryLevel) are not top-level lines in the file.
    { id: levelId, __parentId: "gid://shopify/InventoryItem/987654321" },
    { __typename: "Location", id: "gid://shopify/Location/42", __parentId: levelId },
  ];
  writeFileSync(fx.jsonl, readFileSync(fx.jsonl, "utf8") + extra.map((x) => JSON.stringify(x)).join("\n") + "\n");
  const r = recompute(loadExport(fx.jsonl));
  assert.deepEqual([r.verdict, r.counts.recomputed], ["pass", 7]);
  assert.deepEqual(r.counts.ignoredRecords, { DiscountAutomaticNode: 1, Metafield: 1, DiscountRedeemCode: 1, Foo: 1, InventoryLevel: 1, Location: 1 });
});

test("a non-money record under an absent non-Order parent is ignored and counted", () => {
  const path = join(scratch(), "missing-parent.jsonl");
  writeFileSync(path, JSON.stringify({ id: "gid://shopify/Foo/2", __parentId: "gid://shopify/Bar/404" }) + "\n");
  assert.deepEqual(loadExport(path).ignored, { Foo: 1 });
});

test("a record the pass cannot place inside an order is refused, so a truncated export cannot pass", () => {
  const dir = scratch();
  const lines = readFileSync(writeSynthetic(join(dir, "fx")).jsonl, "utf8").trimEnd().split("\n");
  const at = lines.length + 1;
  const cases: [object, RegExp][] = [
    // An order's line whose order is not in the file (the order's line was cut off).
    [{ id: "gid://shopify/LineItem/1", __parentId: "gid://shopify/Order/404", quantity: 1 }, new RegExp(`line ${at}: LineItem names a parent that is not`)],
    [{ id: "gid://shopify/LineItem/1", __parentId: "gid://shopify/Bar/404", quantity: 1 }, new RegExp(`line ${at}: LineItem names a parent that is not`)],
    // Any child of an Order that is missing from the file (truncated export).
    [{ id: "gid://shopify/Fulfillment/2", __parentId: "gid://shopify/Order/404" }, new RegExp(`line ${at}: Fulfillment names a parent that is not`)],
    // A child whose __parentId is not a Shopify GID (cannot tell whether its parent is an order).
    [{ id: "gid://shopify/Foo/2", __parentId: "orphan-404" }, new RegExp(`line ${at}: Foo names a parent that is not`)],
    // An order part with no parent at all.
    [{ id: "gid://shopify/Refund/3", totalRefundedSet: null }, new RegExp(`line ${at}: Refund has no __parentId`)],
    // An order hanging off a record the pass ignores (a customer-rooted query) is not dropped with it.
    [{ id: "gid://shopify/Order/5", __parentId: "gid://shopify/Customer/6" }, new RegExp(`line ${at}: Order names a parent that is not`)],
  ];
  for (const [record, pattern] of cases) {
    const path = join(dir, `case-${cases.findIndex((c) => c[0] === record)}.jsonl`);
    const customer = JSON.stringify({ id: "gid://shopify/Customer/6" });
    writeFileSync(path, [...lines, JSON.stringify(record), customer].join("\n") + "\n");
    assert.throws(() => loadExport(path), pattern);
  }
});

test("an order the engine refuses fails the run, and an order with records the pass does not replay makes it incomplete", () => {
  const order = (over: Partial<ExportOrder>): ExportOrder => ({
    id: "gid://shopify/Order/1", name: "#1", currency: "USD", taxesIncluded: true, unmodelled: [], refunds: [],
    lines: [{ key: "l1", quantity: 1n, unitMinor: 1100n, discountMinor: 0n, taxMinor: 100n }], shipping: { priceMinor: 550n, discountMinor: 0n, taxMinor: 50n },
    reported: { total: 1650n, tax: 150n, discount: 0n, shipping: 550n, refunded: 0n, currentTotal: 1650n }, ...over,
  });
  // A tax-included order with taxed shipping is recomputed (LEDGER2A4); a currency the engine's table does not hold is refused.
  assert.equal(recompute({ format: "jsonl", ignored: {}, orders: [order({})] }).verdict, "pass");
  const kwd = order({ currency: "KWD", lines: [{ key: "l1", quantity: 1n, unitMinor: 1100n, discountMinor: 0n, taxMinor: null }] });
  const refused = recompute({ format: "jsonl", ignored: {}, orders: [kwd] });
  assert.deepEqual([refused.verdict, refused.refused], ["fail", [{ order: "#1", orderId: "gid://shopify/Order/1", step: "allocate tax", code: "CurrencyError" }]]);
  const skipped = recompute({ format: "jsonl", ignored: {}, orders: [order({ unmodelled: ["Return"], name: "#2" })] });
  assert.deepEqual([skipped.verdict, skipped.skipped.map((s) => s.order), skipped.counts.recomputed], ["incomplete", ["#2"], 0]);
});

// LEDGER2A4: a 24-order export shaped on the dev store's Tier 2 set, built from Shopify #1009's numbers (tax included: shipping 12.00 = 10.00
// net + 2.00 VAT, Shopify's shipping money 12.00). Shopify's figures are plain sums over the table, independent of the engine.
test("a 24-order export with tax-included shipping recomputes all 24 with no money difference; #1009's shipping is 12.00 as Shopify's", () => {
  type Spec = { incl: boolean; currency?: string; lines: [unit: bigint, qty: bigint, discount: bigint, tax: bigint][]; ship?: [price: bigint, discount: bigint, tax: bigint];
    refunds?: { units?: [index: number, qty: bigint][]; ship?: bigint }[] };
  const specs: Spec[] = [];
  for (let i = 0; i < 24; i++) {
    const incl = i % 3 !== 1;
    const tax = (gross: bigint) => (incl ? gross / 6n : gross / 5n); // 20% VAT inside an included price, or 20% added
    const qty = i % 5 === 0 ? 1n : 1n + BigInt(i % 2); // a unit refund of a two-unit tax-included line rounds apart (pre-existing, see REPORT)
    specs.push({ incl, currency: i === 13 ? "JPY" : "EUR", lines: [[1000n + BigInt(i) * 100n, qty, 0n, tax((1000n + BigInt(i) * 100n) * qty)]],
      ship: i % 4 === 3 ? undefined : [600n + BigInt(i), 0n, tax(600n + BigInt(i))],
      refunds: i % 5 === 0 ? [{ units: [[0, 1n]] }] : i % 5 === 2 && i % 4 !== 3 ? [{ ship: 1n }] : [] });
  }
  specs[8] = { incl: true, lines: [[2400n, 1n, 0n, 400n]], ship: [1200n, 0n, 200n] }; // #1009
  specs[10] = { incl: true, lines: [[2400n, 1n, 0n, 400n]], ship: [1200n, 1200n, 0n] }; // shipping covered by a discount
  specs[11] = { incl: true, lines: [[2400n, 1n, 0n, 400n]], ship: [1201n, 0n, 201n], refunds: [{ ship: 333n }, { ship: 868n }] }; // two partial shipping refunds
  specs[13] = { incl: true, currency: "JPY", lines: [[5500n, 1n, 0n, 500n]], ship: [1100n, 0n, 100n], refunds: [{ units: [[0, 1n]], ship: 1100n }] };
  const orders: ExportOrder[] = specs.map((s, i) => {
    const lineValue = ([unit, qty, discount, tax]: Spec["lines"][number]) => unit * qty - discount + (s.incl ? 0n : tax);
    const [price, sdisc, stax] = s.ship ?? [0n, 0n, 0n];
    const shipValue = price - sdisc + (s.incl ? 0n : stax);
    const total = s.lines.reduce((a, l) => a + lineValue(l), 0n) + shipValue;
    const refunds = (s.refunds ?? []).map((r, k) => {
      const units = (r.units ?? []).reduce((a, [x, q]) => a + (lineValue(s.lines[x]) * q) / s.lines[x][1], 0n);
      const ship = r.ship === 1n ? shipValue : r.ship ?? 0n;
      return { key: `r${i}-${k}`, amountMinor: units + ship, lines: (r.units ?? []).map(([x, q]) => ({ line: `l${i}-${x}`, quantity: q })), shippingMinor: r.ship ? ship : null };
    });
    const refunded = refunds.reduce((a, r) => a + r.amountMinor, 0n);
    return {
      id: `gid://shopify/Order/${1001 + i}`, name: `#${1001 + i}`, currency: s.currency ?? "EUR", taxesIncluded: s.incl, unmodelled: [], refunds,
      lines: s.lines.map(([unitMinor, quantity, discountMinor, taxMinor], x) => ({ key: `l${i}-${x}`, quantity, unitMinor, discountMinor, taxMinor })),
      shipping: { priceMinor: price, discountMinor: sdisc, taxMinor: s.ship ? stax : null },
      reported: { total, tax: s.lines.reduce((a, l) => a + l[3], 0n) + stax, discount: s.lines.reduce((a, l) => a + l[2], 0n) + sdisc,
        shipping: price, refunded, currentTotal: total - refunded },
    };
  });
  const r = recompute({ format: "jsonl", ignored: {}, orders });
  assert.deepEqual([r.verdict, r.counts.recomputed, r.counts.refused, r.counts.differences], ["pass", 24, 0, 0], JSON.stringify([r.refused, r.differences]));
  assert.equal(orders.filter((o) => o.taxesIncluded && (o.shipping.taxMinor ?? 0n) > 0n).length > 10, true, "most orders are tax-included with taxed shipping");
  const o1009 = engineFigures(orders[8]);
  assert.deepEqual([o1009.shipping, o1009.tax, o1009.total], [1200n, 600n, 3600n]);
});

test("shipping discount from ShippingLine originalPriceSet minus discountedPriceSet matches Shopify totals, with and without refunds", () => {
  const dir = scratch();
  const bag = (amount: string) => ({ shopMoney: { amount, currencyCode: "USD" } });
  const write = (name: string, rows: object[]) => {
    const p = join(dir, name);
    writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return p;
  };
  // 1. 100.00 of items (2 x 50.00), shipping 15.00 original and 5.00 discounted (10.00 shipping discount), no discountAllocations on ShippingLine.
  // Plain arithmetic: total = 100.00 + 5.00 = 105.00, discount = 10.00, shipping = 15.00 (pre-discount totalShippingPriceSet), current_total = 105.00.
  const discountedPath = write("ship-discount.jsonl", [
    {
      id: "gid://shopify/Order/1029", name: "#1029", currencyCode: "USD", taxesIncluded: false,
      totalPriceSet: bag("105.00"), totalTaxSet: bag("0.00"), totalDiscountsSet: bag("10.00"),
      totalShippingPriceSet: bag("15.00"), totalRefundedSet: bag("0.00"), currentTotalPriceSet: bag("105.00"),
    },
    { id: "gid://shopify/LineItem/10291", __parentId: "gid://shopify/Order/1029", quantity: 2, originalUnitPriceSet: bag("50.00"), discountAllocations: [], taxLines: [] },
    { id: "gid://shopify/ShippingLine/10292", __parentId: "gid://shopify/Order/1029", originalPriceSet: bag("15.00"), discountedPriceSet: bag("5.00"), taxLines: [] },
  ]);
  const rDisc = recompute(loadExport(discountedPath));
  assert.deepEqual([rDisc.verdict, rDisc.differences], ["pass", []]);
  const figsDisc = engineFigures(loadExport(discountedPath).orders[0]);
  assert.deepEqual([figsDisc.total, figsDisc.discount, figsDisc.shipping, figsDisc.current_total], [10500n, 1000n, 1500n, 10500n]);

  // 2. Same order with inline Order.shippingLine (the shape src/importer/shopify-api.ts queries) and a full 10.00 shipping discount (FREESHIPPING2026).
  const inlineFreePath = write("ship-discount-inline.jsonl", [
    {
      id: "gid://shopify/Order/10290", name: "#10290", currencyCode: "USD", taxesIncluded: false,
      totalPriceSet: bag("100.00"), totalTaxSet: bag("0.00"), totalDiscountsSet: bag("10.00"),
      totalShippingPriceSet: bag("10.00"), totalRefundedSet: bag("0.00"), currentTotalPriceSet: bag("100.00"),
      shippingLine: { title: "Standard", originalPriceSet: bag("10.00"), discountedPriceSet: bag("0.00"), taxLines: [] },
    },
    { id: "gid://shopify/LineItem/102901", __parentId: "gid://shopify/Order/10290", quantity: 2, originalUnitPriceSet: bag("50.00"), discountAllocations: [], taxLines: [] },
  ]);
  const rFree = recompute(loadExport(inlineFreePath));
  assert.deepEqual([rFree.verdict, rFree.differences], ["pass", []]);

  // 3. Same order with no shipping discount (original 15.00, discounted 15.00): unchanged.
  const noDiscountPath = write("ship-no-discount.jsonl", [
    {
      id: "gid://shopify/Order/10293", name: "#10293", currencyCode: "USD", taxesIncluded: false,
      totalPriceSet: bag("115.00"), totalTaxSet: bag("0.00"), totalDiscountsSet: bag("0.00"),
      totalShippingPriceSet: bag("15.00"), totalRefundedSet: bag("0.00"), currentTotalPriceSet: bag("115.00"),
    },
    { id: "gid://shopify/LineItem/102931", __parentId: "gid://shopify/Order/10293", quantity: 2, originalUnitPriceSet: bag("50.00"), discountAllocations: [], taxLines: [] },
    { id: "gid://shopify/ShippingLine/102932", __parentId: "gid://shopify/Order/10293", originalPriceSet: bag("15.00"), discountedPriceSet: bag("15.00"), taxLines: [] },
  ]);
  const rNoDisc = recompute(loadExport(noDiscountPath));
  assert.deepEqual([rNoDisc.verdict, rNoDisc.differences], ["pass", []]);
  const figsNoDisc = engineFigures(loadExport(noDiscountPath).orders[0]);
  assert.deepEqual([figsNoDisc.total, figsNoDisc.discount, figsNoDisc.shipping, figsNoDisc.current_total], [11500n, 0n, 1500n, 11500n]);

  // 4. Shipping discount on an order that has a refund (1 item of 50.00 and the 5.00 discounted shipping refunded = 55.00 refunded; current_total = 50.00).
  const refundedPath = write("ship-discount-refund.jsonl", [
    {
      id: "gid://shopify/Order/10294", name: "#10294", currencyCode: "USD", taxesIncluded: false,
      totalPriceSet: bag("105.00"), totalTaxSet: bag("0.00"), totalDiscountsSet: bag("10.00"),
      totalShippingPriceSet: bag("15.00"), totalRefundedSet: bag("55.00"), currentTotalPriceSet: bag("50.00"),
    },
    { id: "gid://shopify/LineItem/102941", __parentId: "gid://shopify/Order/10294", quantity: 2, originalUnitPriceSet: bag("50.00"), discountAllocations: [], taxLines: [] },
    { id: "gid://shopify/ShippingLine/102942", __parentId: "gid://shopify/Order/10294", originalPriceSet: bag("15.00"), discountedPriceSet: bag("5.00"), taxLines: [] },
    {
      id: "gid://shopify/Refund/102943", __parentId: "gid://shopify/Order/10294", totalRefundedSet: bag("55.00"),
      refundLineItems: { nodes: [{ lineItem: { id: "gid://shopify/LineItem/102941" }, quantity: 1 }] },
      refundShippingLines: { nodes: [{ subtotalAmountSet: bag("5.00"), taxAmountSet: bag("0.00") }] },
    },
  ]);
  const rRef = recompute(loadExport(refundedPath));
  assert.deepEqual([rRef.verdict, rRef.differences], ["pass", []]);
  const figsRef = engineFigures(loadExport(refundedPath).orders[0]);
  assert.deepEqual([figsRef.total, figsRef.discount, figsRef.shipping, figsRef.refunded, figsRef.current_total], [10500n, 1000n, 1500n, 5500n, 5000n]);
});

for (const { name, id, second, payout, later, total, current, taxed } of [
  { name: "#1027 even exchange", id: 1027, second: "699.95", payout: "0.00", total: "1399.90", current: "699.95" },
  { name: "uneven exchange with separate cash back", id: 10271, second: "599.95", payout: "0.00", later: "100.00", total: "1299.90", current: "599.95" },
  { name: "restock with full cash refund later", id: 10272, second: "699.95", payout: "0.00", later: "699.95", total: "1399.90", current: "699.95" },
  { name: "#1026 with 110.00 retained", id: 1026, second: "699.95", payout: "589.95", total: "1509.90", current: "809.95" },
  { name: "taxed return with 110.00 retained", id: 10260, second: "699.95", payout: "659.95", total: "1649.90", current: "879.95", taxed: true },
]) {
  test(`RETURN fees: ${name}`, () => {
    const dir = scratch();
    const path = join(dir, "bulk.jsonl");
    const bag = (amount: string) => ({ shopMoney: { amount, currencyCode: "USD" } });
    const orderId = `gid://shopify/Order/${id}`;
    const rows = [
      {
        id: orderId, name: `#${id}`, currencyCode: "USD", taxesIncluded: false,
        totalPriceSet: bag(total), totalTaxSet: bag(taxed ? "140.00" : "0.00"), totalDiscountsSet: bag("0.00"),
        totalShippingPriceSet: bag("0.00"), totalRefundedSet: bag(later ?? payout), currentTotalPriceSet: bag(current), netPaymentSet: bag(current),
      },
      ...["699.95", second].map((price, i) => ({
        id: `gid://shopify/LineItem/${i + 1}`, __parentId: orderId, quantity: 1, originalUnitPriceSet: bag(price),
        discountAllocations: [], taxLines: taxed ? [{ priceSet: bag("70.00") }] : [],
      })),
      { id: "gid://shopify/Refund/1", __parentId: orderId, totalRefundedSet: bag(payout) },
      {
        __typename: "RefundLineItem", id: "gid://shopify/RefundLineItem/1", __parentId: "gid://shopify/Refund/1",
        lineItem: { id: "gid://shopify/LineItem/1" }, quantity: 1, restockType: "RETURN",
        subtotalSet: bag("699.95"), totalTaxSet: bag(taxed ? "70.00" : "0.00"),
      },
      ...(later ? [{ id: "gid://shopify/Refund/2", __parentId: orderId, totalRefundedSet: bag(later) }] : []),
    ];
    writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const loaded = loadExport(path);
    const report = recompute(loaded);
    assert.deepEqual([report.verdict, report.differences], ["pass", []]);
    const { total: price, current_total, refunded } = engineFigures(loaded.orders[0]);
    if (id === 1026) assert.deepEqual([price, current_total, refunded], [150990n, 80995n, 58995n]);
    if (id === 1027) {
      assert.deepEqual([price, current_total, refunded], [139990n, 69995n, 0n]);
      assert.equal(shopifyMoney(loadBulkDirectory(dir)).get("#1027")?.net_payment, 69995);
    }
  });
}

test("retained return fees on RETURN refunds adjust total and current_total without affecting non-RETURN, zero-fee, or negative-diff refunds", () => {
  const dir = scratch();
  const bag = (amount: string) => ({ shopMoney: { amount, currencyCode: "USD" } });
  const write = (name: string, rows: object[]) => {
    const p = join(dir, name);
    writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return p;
  };
  const baseOrder = (id: number, totals: { total: string; refunded: string; current: string }) => [
    {
      id: `gid://shopify/Order/${id}`, name: `#${id}`, currencyCode: "USD", taxesIncluded: false,
      totalPriceSet: bag(totals.total), totalTaxSet: bag("0.00"), totalDiscountsSet: bag("0.00"),
      totalShippingPriceSet: bag("0.00"), totalRefundedSet: bag(totals.refunded), currentTotalPriceSet: bag(totals.current),
    },
    { id: `gid://shopify/LineItem/${id}1`, __parentId: `gid://shopify/Order/${id}`, quantity: 2, originalUnitPriceSet: bag("699.95"), discountAllocations: [], taxLines: [] },
  ];

  const pNoFee = write("return-no-fee.jsonl", [
    ...baseOrder(10261, { total: "1399.90", refunded: "699.95", current: "699.95" }),
    {
      id: "gid://shopify/Refund/102612", __parentId: "gid://shopify/Order/10261", totalRefundedSet: bag("699.95"),
      refundLineItems: { nodes: [{ lineItem: { id: "gid://shopify/LineItem/102611" }, quantity: 1, restockType: "RETURN", subtotalSet: bag("699.95") }] },
    },
  ]);
  assert.deepEqual([recompute(loadExport(pNoFee)).verdict, recompute(loadExport(pNoFee)).differences], ["pass", []]);

  const pTwo = write("return-two-refunds-one-fee.jsonl", [
    ...baseOrder(10263, { total: "1509.90", refunded: "1289.90", current: "110.00" }),
    {
      id: "gid://shopify/Refund/102632", __parentId: "gid://shopify/Order/10263", totalRefundedSet: bag("589.95"),
      refundLineItems: { nodes: [{ lineItem: { id: "gid://shopify/LineItem/102631" }, quantity: 1, restockType: "RETURN", subtotalSet: bag("699.95") }] },
    },
    {
      id: "gid://shopify/Refund/102633", __parentId: "gid://shopify/Order/10263", totalRefundedSet: bag("699.95"),
      refundLineItems: { nodes: [{ lineItem: { id: "gid://shopify/LineItem/102631" }, quantity: 1, restockType: "RETURN", subtotalSet: bag("699.95") }] },
    },
  ]);
  const rTwo = recompute(loadExport(pTwo));
  assert.deepEqual([rTwo.verdict, rTwo.differences], ["pass", []]);

  const pGoodwill = write("return-plus-goodwill.jsonl", [
    ...baseOrder(10264, { total: "1509.90", refunded: "639.95", current: "809.95" }),
    {
      id: "gid://shopify/Refund/102642", __parentId: "gid://shopify/Order/10264", totalRefundedSet: bag("589.95"),
      refundLineItems: { nodes: [{ lineItem: { id: "gid://shopify/LineItem/102641" }, quantity: 1, restockType: "RETURN", subtotalSet: bag("699.95") }] },
    },
    {
      id: "gid://shopify/Refund/102643", __parentId: "gid://shopify/Order/10264", totalRefundedSet: bag("50.00"),
      refundLineItems: { nodes: [] },
    },
  ]);
  const rGoodwill = recompute(loadExport(pGoodwill));
  assert.deepEqual([rGoodwill.verdict, rGoodwill.differences], ["pass", []]);

  for (const [label, restockType, refunded] of [
    ["cancel", "CANCEL", "589.95"],
    ["no-restock", "NO_RESTOCK", "589.95"],
    ["negative-diff", "RETURN", "750.00"],
  ] as const) {
    const p = write(`return-skip-${label}.jsonl`, [
      ...baseOrder(10265, { total: "1399.90", refunded, current: "699.95" }),
      {
        id: "gid://shopify/Refund/102652", __parentId: "gid://shopify/Order/10265", totalRefundedSet: bag(refunded),
        refundLineItems: { nodes: [{ lineItem: { id: "gid://shopify/LineItem/102651" }, quantity: 1, restockType, subtotalSet: bag("699.95") }] },
      },
    ]);
    const res = recompute(loadExport(p));
    assert.deepEqual([res.verdict, res.differences], ["pass", []], label);
  }
});
