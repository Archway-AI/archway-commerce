import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { toCsv } from "./csv.ts";
import { readInputs } from "./files.ts";

const fixture = new URL("../../scripts/import-shopify/fixtures/orders-history-conflict.csv", import.meta.url).pathname;

test("Shopify order columns determine the amounts and a conflicting history cell rejects only its order", () => {
  const { drafts } = readInputs({ orders: [fixture] }, "USD");
  assert.deepEqual(drafts.errors.map((error) => error.ref), ["#1042"]);
  assert.match(drafts.errors[0].message, /Archway History.*conflict/i);
  assert.deepEqual(drafts.orders.map(({ body }) => [body.name, body.totalMinor]), [["#1043", 250]]);
  assert.equal((drafts.orders[0].body.lineItems as { priceMinor: number }[])[0].priceMinor, 125);
});

test("an edited line is checked even when the total agrees, and removing stale history accepts the visible edit", () => {
  const source = readFileSync(fixture, "utf8").replace('""totalMinor"":100', '""totalMinor"":200');
  const read = (input: string) => readInputs({ orders: ["orders.csv"] }, "USD", () => input).drafts;
  const conflict = read(source);
  assert.match(conflict.errors[0].message, /priceMinor/);
  const accepted = read(source.replace(/,"\{[^\n]+/, ","));
  assert.deepEqual(accepted.errors, []);
  const { totalMinor, lineItems } = accepted.orders[0].body;
  assert.equal(totalMinor, 200);
  assert.equal((lineItems as { priceMinor: number }[])[0].priceMinor, 200);
});

test("sparse history preserves visible shipping and taxes, and a stale fulfillment date is reported", () => {
  const read = (history: Record<string, unknown>) => {
    const text = toCsv(
      ["Name", "Currency", "Created at", "Lineitem name", "Lineitem quantity", "Lineitem price", "Total", "Taxes", "Tax 1 Name",
        "Tax 1 Value", "Shipping", "Shipping Method", "Fulfilled at", "Lineitem fulfillment status", "Archway History"],
      [["#4", "USD", "2025-07-01", "Cup", 1, "2.00", "3.25", "0.25", "Local tax", "0.25", "1.00", "Express",
        "2025-08-22", "fulfilled", JSON.stringify(history)]],
    );
    return readInputs({ orders: ["orders.csv"] }, "USD", () => text).drafts;
  };
  const sparse = read({ taxLines: [] });
  assert.deepEqual(sparse.errors, []);
  assert.deepEqual(sparse.orders[0].body.taxLines, [{ title: "Local tax", rate: null, amountMinor: 25 }]);
  assert.deepEqual(sparse.orders[0].body.shippingLines, [{ title: "Express", priceMinor: 100 }]);
  const stale = read({ fulfillments: [{ sourceId: "1", createdAt: "2025-07-01", lineItems: [{ lineIndex: 0, quantity: 1 }] }] });
  assert.equal(stale.orders.length, 0);
  assert.match(stale.errors[0].message, /Fulfilled at/);
});

test("the optional Lineitem gift card column says whether a line sold a gift card; a file without it, or an empty cell, does not say (Codex IMPREV2 #4)", () => {
  const read = (headers: string[], cells: string[][]) =>
    readInputs({ orders: ["orders.csv"] }, "USD", () => toCsv(["Name", "Currency", "Created at", "Lineitem name", "Lineitem quantity", "Lineitem price", "Total", ...headers],
      cells.map((c, i) => [i === 0 ? "#7" : "#7", "USD", "2025-07-01", `Item ${i}`, 1, "25.00", i === 0 ? "75.00" : "", ...c]))).drafts;
  const flagged = read(["Lineitem gift card"], [["false"], ["true"], [""]]);
  assert.deepEqual(flagged.errors, []);
  assert.deepEqual((flagged.orders[0].body.lineItems as { isGiftCard?: boolean }[]).map((l) => l.isGiftCard), [false, true, undefined]);
  const plain = read([], [[], [], []]);
  assert.deepEqual((plain.orders[0].body.lineItems as { isGiftCard?: boolean }[]).map((l) => l.isGiftCard), [undefined, undefined, undefined]);
});

test("an edited Lineitem gift card conflicts with the retained history, and clearing the history imports the column (Codex IMPREV3 #4)", () => {
  const read = (gift: string, history: string) => readInputs({ orders: ["orders.csv"] }, "USD", () => toCsv(
    ["Name", "Currency", "Created at", "Lineitem name", "Lineitem quantity", "Lineitem price", "Total", "Lineitem gift card", "Archway History"],
    [["#8", "USD", "2025-07-01", "Poster", 1, "25.00", "25.00", gift, history]])).drafts;
  const history = JSON.stringify({ lineItems: [{ quantity: 1, priceMinor: 2500, isGiftCard: false }] });
  const unchanged = read("false", history);
  assert.deepEqual(unchanged.errors, []);
  assert.equal((unchanged.orders[0].body.lineItems as { isGiftCard?: boolean }[])[0].isGiftCard, false);
  const edited = read("true", history);
  assert.deepEqual(edited.errors.map((e) => e.ref), ["#8"]);
  assert.match(edited.errors[0].message, /Archway History conflicts.*gift card/i);
  const cleared = read("true", "");
  assert.deepEqual(cleared.errors, []);
  assert.equal((cleared.orders[0].body.lineItems as { isGiftCard?: boolean }[])[0].isGiftCard, true);
  // An empty cell does not say, so the history's flag stands.
  assert.equal((read("", history).orders[0].body.lineItems as { isGiftCard?: boolean }[])[0].isGiftCard, false);
});
