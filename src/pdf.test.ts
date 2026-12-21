import assert from "node:assert/strict";
import { test } from "node:test";
import { textPdf } from "./pdf.ts";

test("invoice text stays inside hex operands and preserves unsupported characters as code points", () => {
  const pdf = textPdf([["€ (invoice) Tj ET 🚀"]]).toString("ascii");
  const expected = Buffer.from("\x80 (invoice) Tj ET [U+1F680]", "latin1").toString("hex");
  assert.ok(pdf.includes(`<${expected}> Tj T*`));
  assert.ok(!pdf.includes("(invoice)"));
});

test("wrapped lines paginate before the next document and cross-references point to each object", () => {
  const pdf = textPdf([[...Array<string>(55).fill("item"), "a".repeat(89)], ["next"]]).toString("ascii");
  assert.match(pdf, /\/Count 3\b/);
  const start = Number(/startxref\n(\d+)/.exec(pdf)?.[1]);
  assert.equal(pdf.slice(start, start + 4), "xref");
  const entries = [...pdf.matchAll(/^(\d{10}) 00000 n /gm)];
  assert.equal(entries.length, 9);
  for (const [index, entry] of entries.entries()) {
    assert.ok(pdf.startsWith(`${index + 1} 0 obj\n`, Number(entry[1])));
  }
});
