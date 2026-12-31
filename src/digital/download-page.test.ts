import assert from "node:assert/strict";
import test from "node:test";
import { downloadPage } from "./download-page.ts";

test("download notices show only the verified shop and its configured storefront", () => {
  const page = downloadPage("Expired", "Contact the shop.", "Cups & <Tea>", "https://shop.example");
  assert.match(page, /Cups &amp; &lt;Tea&gt;.*href="https:\/\/shop.example">Shop/);
  assert.doesNotMatch(downloadPage("Unavailable", ""), /href=|Cups/);
  assert.doesNotMatch(downloadPage("Expired", "", "Shop", "javascript:bad"), /href=/);
});
