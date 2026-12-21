import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRedirectCsv } from "./redirect-csv.ts";

test("redirect CSV reads Shopify columns by name, including quoted cells and an optional BOM", () => {
  assert.deepEqual(parseRedirectCsv('\ufeffRedirect to,Redirect from\r\n"/new,a","/old,b"\r\n'), [
    { number: 2, path: "/old,b", target: "/new,a", error: null },
  ]);
});

test("a malformed record is marked individually and the following record is preserved", () => {
  const rows = parseRedirectCsv("Redirect from,Redirect to\n/missing-column\n/extra,/target,wrong\n/good,/new\n");
  assert.ok(rows[0].error);
  assert.ok(rows[1].error);
  assert.deepEqual(rows[2], { number: 4, path: "/good", target: "/new", error: null });
});

test("blank spreadsheet rows are omitted but later errors retain their row numbers", () => {
  const rows = parseRedirectCsv("\nRedirect from,Redirect to\r\n/good,/new\r\n\r\n/short\r\n");
  assert.deepEqual(rows.map(row => row.number), [3, 5]);
  assert.ok(rows[1].error);
});

test("an unknown header or unfinished quote refuses the file before preview", () => {
  assert.throws(() => parseRedirectCsv("From,To\n/old,/new"), /Redirect from/);
  assert.throws(() => parseRedirectCsv('Redirect from,Redirect to\n/old,"/unfinished'), /quoted/);
});
