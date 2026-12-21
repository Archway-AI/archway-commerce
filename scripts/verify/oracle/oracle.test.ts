// pnpm verify fast: needs no database
// The oracle's comparison machinery and verdicts, without a database: the hand arithmetic of the synthetic export, a planted one-cent difference
// reported as exactly one row, the independent sales and filter computations, and `incomplete` when there is nothing to compare.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { scratchBase } from "./paths.ts";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { overallOf } from "../verdict.ts";
import { anonymizeMain, verifyFixtures } from "./anonymize.ts";
import { handMoney, parseOracle, runOracle } from "./cli.ts";
import {
  bucketSales, compareCustomers, compareMoney, compareSales, customerToErase, dayIn, filterCollection, shopifyCustomers, shopifyMoney, salesEvents, type CatalogProduct, type Export,
} from "./model.ts";
import { price, roundHalfUp, split, synthesize, writeSynthetic, ORDER_SPECS, CUSTOMERS } from "./synthetic.ts";

const scratch = mkdtempSync(join(scratchBase(), "oracle-cmp-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** The synthetic export as the oracle reads an export directory. */
function exportOf(): Export {
  const x = synthesize();
  const byType = new Map<string, any[]>(), children = new Map<string, any[]>();
  const typeOf = (n: any): string => n.__typename ?? /^gid:\/\/shopify\/([A-Za-z]+)\//.exec(n.id)?.[1] ?? "unknown";
  for (const n of [...x.bulk, x.shop] as any[]) {
    if (n.__parentId) (children.get(n.__parentId) ?? children.set(n.__parentId, []).get(n.__parentId)!).push(n);
    else (byType.get(typeOf(n)) ?? byType.set(typeOf(n), []).get(typeOf(n))!).push(n);
  }
  return { nodes: x.bulk, byType, children, shop: x.shop, bulkFiles: ["bulk.jsonl"] };
}

describe("the synthetic export's hand arithmetic", () => {
  test("rounding and splitting", () => {
    assert.equal(roundHalfUp(8325, 10), 833);
    assert.equal(roundHalfUp(13_569_875, 100_000), 136);
    assert.equal(roundHalfUp(-5, 10), -1);
    assert.deepEqual(split(833, [1800, 2500, 1250]), [271, 375, 187]);
    assert.deepEqual(split(5, [0, 1, 1]), [0, 3, 2]);
  });
  test("pinned orders: the numbers worked out by hand in synthetic.ts", () => {
    const by = new Map(ORDER_SPECS.map((o) => [o.number, price(o)]));
    const o1001 = by.get(1001)!;
    assert.deepEqual([o1001.gross, o1001.discount, o1001.tax, o1001.shippingTax, o1001.total], [5550, 833, 490, 71, 6002]);
    assert.deepEqual(o1001.lines.map((l) => [l.discount, l.tax]), [[271, 136], [375, 189], [187, 94]]);
    // Tax included at 20 %: 5000 x 20000 / 120000 = 833.33 -> 833 on the tees, 600 x 20000 / 120000 = 100 on shipping; the total holds it.
    assert.deepEqual([by.get(1002)!.tax, by.get(1002)!.total], [933, 5600]);
    // A partial refund of one of two books: 2500 / 2 = 1250 and tax 222 / 2 = 111.
    assert.deepEqual([by.get(1003)!.total, by.get(1003)!.refunded, by.get(1003)!.financial], [5182, 1361, "PARTIALLY_REFUNDED"]);
    // A full refund with shipping: 2700 + roundHalfUp(2700 x 8875 / 100000) = 240 + 500.
    assert.deepEqual([by.get(1004)!.total, by.get(1004)!.refunded, by.get(1004)!.current, by.get(1004)!.financial], [3440, 3440, 0, "REFUNDED"]);
    // The edited order: 1250 + 1800 + tax 111 + 160 + 500 shipping; before the edit 1250 + 111 + 500.
    assert.deepEqual([by.get(1006)!.total, by.get(1006)!.original], [3821, 1861]);
    // A gift card sale carries no tax; the cancelled order pays nothing.
    assert.deepEqual([by.get(1007)!.total, by.get(1007)!.tax], [5000, 0]);
    assert.deepEqual([by.get(1015)!.financial, by.get(1015)!.netPayment], ["VOIDED", 0]);
  });
  test("every order adds up: total = gross - discount + shipping + tax (excluded), and the export says so", () => {
    for (const o of ORDER_SPECS) {
      const p = price(o);
      assert.equal(p.total, p.gross - p.discount + p.shipping + (o.included ? 0 : p.tax), `#${o.number}`);
      assert.equal(p.lines.reduce((a, l) => a + l.discount, 0), p.discount);
    }
    assert.equal(ORDER_SPECS.length, 40);
    assert.equal(compareMoney(shopifyMoney(exportOf()), handMoney()).length, 0);
  });
  test("coverage: the cases the oracle brief names are all in the export", () => {
    const x = exportOf();
    const types = new Set([...x.children.values()].flat().map((n) => n.__typename ?? /shopify\/(\w+)\//.exec(n.id)?.[1]));
    for (const t of ["Refund", "Return", "OrderEditAgreement", "Fulfillment", "OrderTransaction", "ShippingLine"]) assert.ok(types.has(t), t);
    for (const t of ["GiftCard", "DraftOrder", "DiscountCodeNode", "Collection"]) assert.ok(x.byType.has(t), t);
    const orders = x.byType.get("Order")!;
    assert.ok(orders.some((o) => o.taxesIncluded) && orders.some((o) => !o.taxesIncluded));
    assert.ok(orders.some((o) => o.presentmentCurrencyCode === "CAD"));
    assert.ok(orders.some((o) => o.customer === null));
    assert.ok(orders.some((o) => o.tags.includes("Subscription")));
    assert.ok([...x.children.values()].flat().some((n) => n.customAttributes?.some((a: any) => a.key === "Child's name")));
    assert.ok(CUSTOMERS.some((c) => c.tags.includes("oracle-erase")));
  });
});

describe("the comparison finds a planted one-cent difference, and only that", () => {
  test("money", () => {
    const hand = handMoney();
    const planted = new Map(hand);
    planted.set("#1017", { ...hand.get("#1017")!, tax: hand.get("#1017")!.tax! + 1 });
    const rows = compareMoney(shopifyMoney(exportOf()), planted);
    assert.deepEqual(rows, [{ key: "#1017", field: "tax", shopify: hand.get("#1017")!.tax, engine: hand.get("#1017")!.tax! + 1, difference: 1 }]);
  });
  test("an order the engine does not have is one row", () => {
    const planted = new Map(handMoney());
    planted.delete("#1020");
    assert.deepEqual(compareMoney(shopifyMoney(exportOf()), planted), [{ key: "#1020", field: "imported", shopify: "yes", engine: "no", difference: null }]);
  });
  test("analytics, by day and by month", () => {
    const tz = "America/New_York";
    const day = bucketSales(salesEvents(exportOf()), "day", tz);
    const planted = new Map(day);
    planted.set("2025-11-02", { ...day.get("2025-11-02")!, taxes: day.get("2025-11-02")!.taxes - 1 });
    assert.deepEqual(compareSales("day", day, planted), [{ key: "day 2025-11-02", field: "taxes", shopify: day.get("2025-11-02")!.taxes, engine: day.get("2025-11-02")!.taxes - 1, difference: -1 }]);
    assert.deepEqual(compareSales("month", bucketSales(salesEvents(exportOf()), "month", tz), bucketSales(salesEvents(exportOf()), "month", tz)), []);
  });
  test("customers", () => {
    const shopify = shopifyCustomers(exportOf());
    const engine = new Map(shopify.map((c) => [c.email, { ordersCount: c.ordersCount, totalSpent: c.totalSpent, tags: c.tags, acceptsMarketing: c.acceptsMarketing, addresses: c.addresses }]));
    assert.deepEqual(compareCustomers(shopify, engine), []);
    const first = shopify[0];
    engine.set(first.email, { ...engine.get(first.email)!, totalSpent: first.totalSpent! + 1 });
    assert.deepEqual(compareCustomers(shopify, engine), [{ key: first.key, field: "totalSpent", shopify: first.totalSpent, engine: first.totalSpent! + 1, difference: 1 }]);
    engine.delete(first.email);
    const rows = compareCustomers(shopify, engine);
    assert.equal(rows[0].key, first.key);
    assert.doesNotMatch(JSON.stringify(rows), /@/, "rows name customers by id, never by email");
  });
});

describe("the independent computations", () => {
  test("shop-timezone day boundaries across the end of daylight saving time", () => {
    const tz = "America/New_York";
    assert.equal(dayIn("2025-11-02T04:30:00Z", tz), "2025-11-02");
    assert.equal(dayIn("2025-11-02T05:30:00Z", tz), "2025-11-02");
    assert.equal(dayIn("2025-11-02T06:30:00Z", tz), "2025-11-02");
    assert.equal(dayIn("2025-11-03T04:30:00Z", tz), "2025-11-02");
    assert.equal(dayIn("2025-11-01T03:59:00Z", tz), "2025-10-31");
    const day = bucketSales(salesEvents(exportOf()), "day", tz);
    assert.equal(day.get("2025-11-02")!.orders, 4, "four DST-week orders fall on Nov 2 in New York");
  });
  test("Shopify semantics: gift cards are not sales, refunds are dated by their own day, an edit sells on its day, an exchange nets to zero", () => {
    const tz = "America/New_York";
    const day = bucketSales(salesEvents(exportOf()), "day", tz);
    assert.equal(day.get("2025-10-08")!.gross_sales, 1800, "the gift card's 5000 is deferred; only #1006's edited mug (Oct 8) sells");
    assert.deepEqual([day.get("2025-11-04")!.returns, day.get("2025-11-04")!.taxes], [2500, -222], "#1017's refund lands in November");
    const exchange = day.get("2025-10-15")!;
    assert.equal(exchange.returns, 2500);
    const month = bucketSales(salesEvents(exportOf()), "month", tz);
    const total = [...month.values()].reduce((a, r) => a + r.total_sales, 0);
    const hand = synthesize().priced.filter((p) => p.financial !== "VOIDED");
    const giftCards = 5000;
    assert.equal(total, hand.reduce((a, p) => a + p.total - p.refunded, 0) - giftCards, "total sales = what was paid less refunds, less the gift card liability");
  });
  test("a filtered collection: only active products, variant filters on one variant, metafields on the product", () => {
    const products: CatalogProduct[] = [
      { handle: "a", status: "ACTIVE", bundle: false, metafields: { "custom.m": "x" }, variants: [{ price: 1000, available: false, options: { Color: "Red" } }, { price: 3000, available: true, options: { Color: "Blue" } }] },
      { handle: "b", status: "ARCHIVED", bundle: false, metafields: {}, variants: [{ price: 1000, available: true, options: {} }] },
    ];
    assert.deepEqual(filterCollection(products, ["a", "b"], []), ["a"]);
    assert.deepEqual(filterCollection(products, ["a", "b"], [{ available: true }, { price: { max: 20 } }]), [], "no single variant is both available and under 20");
    assert.deepEqual(filterCollection(products, ["a", "b"], [{ variantOption: { name: "Color", value: "Blue" } }, { productMetafield: { namespace: "custom", key: "m", value: "x" } }]), ["a"]);
  });
  test("the customer to erase is the one tagged oracle-erase", () => {
    assert.equal(customerToErase(exportOf())!.key, "gid://shopify/Customer/702");
  });
});

describe("the oracle refuses fixtures that are not a clean anonymizer output", () => {
  const raw = join(scratch, "gate-raw"), anon = join(scratch, "gate-anon");
  writeSynthetic(raw);
  assert.equal(anonymizeMain(["--in", raw, "--out", anon]), 0);
  const copy = (name: string) => { const dir = join(scratch, name); cpSync(anon, dir, { recursive: true }); return dir; };

  test("a clean output passes the gate", () => assert.deepEqual(verifyFixtures(anon), { ok: true }));
  test("a raw export (no MANIFEST.json) is refused, and runOracle exits 2 before any database", async () => {
    assert.match((verifyFixtures(raw) as { reason: string }).reason, /no MANIFEST\.json/);
    const opts = parseOracle(["--money", "--customers", "--fixtures", raw, "--out", join(scratch, "gate-run")]);
    assert.equal(await runOracle(opts as Exclude<typeof opts, "help">, {}), 2);
    assert.equal(existsSync(join(scratch, "gate-run")), false, "refused before the output directory exists");
  });
  test("a changed data file, a missing file, an extra file, a salt, another version or a report that is not clean are refused", () => {
    const changed = copy("gate-changed"); appendFileSync(join(changed, "bulk.jsonl"), "{}\n");
    assert.match((verifyFixtures(changed) as { reason: string }).reason, /sha256/);
    const missing = copy("gate-missing"); rmSync(join(missing, "shop.json"));
    assert.match((verifyFixtures(missing) as { reason: string }).reason, /missing/);
    const extra = copy("gate-extra"); writeFileSync(join(extra, "orders.json"), "[]");
    assert.match((verifyFixtures(extra) as { reason: string }).reason, /not listed/);
    const salted = copy("gate-salt"); writeFileSync(join(salted, "salt.key"), Buffer.alloc(32));
    assert.match((verifyFixtures(salted) as { reason: string }).reason, /salt/);
    const old = copy("gate-version");
    const m = JSON.parse(readFileSync(join(old, "MANIFEST.json"), "utf8")); m.anonymizerVersion = "1"; writeFileSync(join(old, "MANIFEST.json"), JSON.stringify(m));
    assert.match((verifyFixtures(old) as { reason: string }).reason, /version 1/);
  });
});

describe("the gate is a privacy check, not only a tamper seal (round 3 item 4)", () => {
  const raw = join(scratch, "gate4-raw"), anon = join(scratch, "gate4-anon");
  writeSynthetic(raw);
  assert.equal(anonymizeMain(["--in", raw, "--out", anon]), 0);
  const copy = (name: string) => { const dir = join(scratch, name); cpSync(anon, dir, { recursive: true }); return dir; };
  const reason = (dir: string) => { const r = verifyFixtures(dir); return r.ok ? "accepted" : r.reason; };
  test("a raw file swapped in with its sha256 recomputed in MANIFEST.json is refused by the leak scan", () => {
    const dir = copy("gate4-swap");
    cpSync(join(raw, "bulk.jsonl"), join(dir, "bulk.jsonl"));
    const m = JSON.parse(readFileSync(join(dir, "MANIFEST.json"), "utf8"));
    for (const f of m.files) if (f.name === "bulk.jsonl") f.sha256 = createHash("sha256").update(readFileSync(join(dir, "bulk.jsonl"))).digest("hex");
    writeFileSync(join(dir, "MANIFEST.json"), JSON.stringify(m));
    assert.match(reason(dir), /leak scan/);
    assert.doesNotMatch(reason(dir), /@|Placeholt|Testerson/, "the reason names paths and counts, never values");
  });
  test("every entry the manifest does not list is refused: .ndjson, upper-case .JSONL, a subdirectory, .git, a salt under another name, a symlink", () => {
    const cases: [string, (dir: string) => void][] = [
      ["ndjson", (d) => writeFileSync(join(d, "orders.ndjson"), "{}\n")],
      ["upper", (d) => writeFileSync(join(d, "MORE.JSONL"), "{}\n")],
      ["subdir", (d) => { mkdirSync(join(d, "raw")); writeFileSync(join(d, "raw", "bulk.jsonl"), "{}\n"); }],
      ["git", (d) => mkdirSync(join(d, ".git"))],
      ["salt", (d) => writeFileSync(join(d, "notes.bin"), Buffer.alloc(32))],
      ["symlink", (d) => symlinkSync(join(raw, "bulk.jsonl"), join(d, "extra.jsonl"))],
    ];
    for (const [name, add] of cases) { const d = copy(`gate4-${name}`); add(d); assert.match(reason(d), /not listed|symlink|directory/, name); }
    const listedLink = copy("gate4-listed-link");
    rmSync(join(listedLink, "shop.json"));
    symlinkSync(join(anon, "shop.json"), join(listedLink, "shop.json"));
    assert.match(reason(listedLink), /symlink/);
  });
});

describe("round 4: a salt is refused even when MANIFEST.json lists it; a Finder .DS_Store in the raw export is ignored", () => {
  const raw = join(scratch, "gate5-raw"), anon = join(scratch, "gate5-anon");
  writeSynthetic(raw);
  writeFileSync(join(raw, ".DS_Store"), Buffer.from([0, 0, 0, 1, 66, 117, 100, 49]));
  test("a raw export holding a .DS_Store anonymizes, and the .DS_Store is not copied", () => {
    assert.equal(anonymizeMain(["--in", raw, "--out", anon]), 0);
    assert.equal(existsSync(join(anon, ".DS_Store")), false);
  });
  test("salt.key, anon.salt.key and x.private are refused even when listed with their sha256", () => {
    for (const name of ["salt.key", "anon.salt.key", "x.private", "SALT.KEY"]) {
      const dir = join(scratch, `gate5-${name}`);
      cpSync(anon, dir, { recursive: true });
      const bytes = readFileSync(join(`${anon}.private`, "salt.key"));
      writeFileSync(join(dir, name), bytes);
      const m = JSON.parse(readFileSync(join(dir, "MANIFEST.json"), "utf8"));
      m.files.push({ name, sha256: createHash("sha256").update(bytes).digest("hex"), records: 0 });
      writeFileSync(join(dir, "MANIFEST.json"), JSON.stringify(m));
      const r = verifyFixtures(dir);
      assert.equal(r.ok, false, name);
      assert.match(r.ok ? "" : r.reason, /salt/, name);
    }
  });
});

describe("round 5: a report edited to carry a name is refused even with its hash recomputed", () => {
  test("the gate scans the whole report", () => {
    const raw = join(scratch, "gate6-raw"), anon = join(scratch, "gate6-anon"), dir = join(scratch, "gate6-edit");
    writeSynthetic(raw);
    assert.equal(anonymizeMain(["--in", raw, "--out", anon]), 0);
    cpSync(anon, dir, { recursive: true });
    const report = JSON.parse(readFileSync(join(dir, "anonymize-report.json"), "utf8"));
    report.catalogReview.flaggedNames = ["Otto Nullsen"];
    const text = JSON.stringify(report);
    writeFileSync(join(dir, "anonymize-report.json"), text);
    const m = JSON.parse(readFileSync(join(dir, "MANIFEST.json"), "utf8"));
    m.report.sha256 = createHash("sha256").update(text).digest("hex");
    writeFileSync(join(dir, "MANIFEST.json"), JSON.stringify(m));
    const r = verifyFixtures(dir);
    assert.equal(r.ok, false);
    assert.doesNotMatch(r.ok ? "" : r.reason, /Otto/);
  });
});

describe("verdicts", () => {
  test("a skipped required part makes a run incomplete, a failed one makes it fail", () => {
    const step = (status: "pass" | "fail" | "skipped") => ({ suite: "oracle", name: status, command: "", exitCode: null, durationMs: 0, status, required: true });
    assert.equal(overallOf([step("pass"), step("skipped")]), "incomplete");
    assert.equal(overallOf([step("pass"), step("skipped"), step("fail")]), "fail");
    assert.equal(overallOf([]), "incomplete");
  });
  test("missing fixtures: incomplete, exit 1, and the reason says so", async () => {
    const opts = parseOracle(["--money", "--fixtures", join(scratch, "nothing-here"), "--out", join(scratch, "missing")]);
    assert.notEqual(opts, "help");
    const code = await runOracle(opts as Exclude<typeof opts, "help">, {});
    assert.equal(code, 1);
    const verdict = JSON.parse(readFileSync(join(scratch, "missing", "VERDICT.json"), "utf8"));
    assert.equal(verdict.overall, "incomplete");
    assert.match(verdict.steps[0].reason, /no anonymized fixtures/);
  });
  test("--self-test passes without a database and reports the planted row", async () => {
    const code = await runOracle({ parts: [], selfTest: true, fixtures: "", out: join(scratch, "self"), keepDb: false, verbose: false }, {});
    assert.equal(code, 0);
    const report = readFileSync(join(scratch, "self", "REPORT.md"), "utf8");
    assert.match(report, /pnpm verify oracle: PASS/);
    assert.match(readFileSync(join(scratch, "self", "VERDICT.json"), "utf8"), /reported #1003 total: shopify 5182, engine 5183, difference 1/);
  });
  test("usage: a part or --self-test, not both; a bad timezone is refused", () => {
    assert.throws(() => parseOracle([]), /name a part/);
    assert.throws(() => parseOracle(["--money", "--self-test"]), /alone/);
    assert.throws(() => parseOracle(["--money", "--shop-tz", "Mars/Olympus"]), /IANA/);
    const ok = parseOracle(["--money", "--customers", "--shop-tz", "Europe/London"]);
    assert.ok(ok !== "help" && ok.parts.join() === "money,customers" && ok.shopTz === "Europe/London");
  });
});
