// A link metafield and a rich text link are written into <a href> by a storefront: they take the url type's schemes and no other.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WriteError } from "../admin/input.ts";
import { normalizeValue } from "./values.ts";

const link = (url: string) => JSON.stringify({ text: "Help", url });
const richText = (url: string) => JSON.stringify({
  type: "root",
  children: [{ type: "paragraph", children: [{ type: "text", value: "See " }, { type: "link", url, title: "Help", children: [{ type: "text", value: "help" }] }] }],
});
const refused = (type: string, value: string) => assert.throws(() => normalizeValue(type, value), (e) => e instanceof WriteError && e.status === 400, `${type} ${value}`);

// A relative reference (a path, a fragment, a network path) names no scheme, so it runs nothing: these types took it before and still take it.
const GOOD = ["https://example.com/help", "http://example.com/", "mailto:help@example.com", "tel:+15551234567", "sms:+15551234567", "/pages/help", "#top", "//cdn.example.com/x"];
const BAD = ["javascript:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)", "data:text/html,<script>alert(2)</script>", "vbscript:msgbox(1)", "file:///etc/passwd"];

test("a link metafield takes the url type's schemes or a relative reference, alone and in a list", () => {
  for (const url of GOOD) {
    assert.equal(normalizeValue("link", link(url)), link(url));
    assert.equal(normalizeValue("list.link", JSON.stringify([JSON.parse(link(url))])), JSON.stringify([JSON.parse(link(url))]));
  }
});

test("a link metafield refuses any other scheme, alone and in a list", () => {
  for (const url of BAD) {
    refused("link", link(url));
    refused("list.link", JSON.stringify([JSON.parse(link(url))]));
  }
});

test("a rich text field takes links of the url type's schemes or a relative reference and refuses any other", () => {
  for (const url of GOOD) assert.equal(normalizeValue("rich_text_field", richText(url)), richText(url));
  for (const url of BAD) refused("rich_text_field", richText(url));
});
