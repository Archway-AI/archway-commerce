// Every departure from Shopify's contract is written in docs/fulfillment-depth.md and has a fixture entry naming the test that holds it.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

const root = new URL("../../", import.meta.url);
const fixture = JSON.parse(readFileSync(new URL("conformance/fulfillment/departures.json", root), "utf8")) as { document: string; departures: { id: string; file: string; test: string }[] };
const doc = readFileSync(new URL(fixture.document, root), "utf8");

describe("departures from Shopify's contract", () => {
  test("each is in the document, and the test that holds it exists", () => {
    assert.ok(fixture.departures.length >= 8);
    for (const d of fixture.departures) {
      assert.ok(doc.includes(`| ${d.id} |`), `${d.id} is in ${fixture.document}`);
      assert.ok(readFileSync(new URL(d.file, root), "utf8").includes(`"${d.test}"`), `${d.id}: no test "${d.test}" in ${d.file}`);
    }
  });
  test("each row of the document's departure table has a fixture entry", () => {
    const section = doc.split("## Departures")[1].split("## Not checked")[0];
    const ids = [...section.matchAll(/^\| ([a-z-]+) \|/gm)].map((m) => m[1]).filter((id) => id !== "Id");
    assert.deepEqual(ids.sort(), fixture.departures.map((d) => d.id).sort());
  });
});
