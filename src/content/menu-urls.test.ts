// An HTTP menu item is a link a storefront writes into <a href>: only schemes a link may use are taken, and a stored item of another scheme is not served.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WriteError } from "../admin/input.ts";
import { menuInput, menuItemUrl, type MenuItem } from "./menus.ts";

const menu = (url: string) => menuInput({ handle: "main", title: "Main", items: [{ title: "Link", type: "HTTP", url }] });
const item = (url: string): MenuItem => ({ id: "i", legacyId: "1", title: "Link", type: "HTTP", resourceId: null, url, tags: [], items: [] });

test("an HTTP menu item takes http, https, mailto, tel and sms links", () => {
  for (const url of ["https://example.com/help", "http://example.com/", "mailto:help@example.com", "tel:+15551234567", "sms:+15551234567"]) {
    assert.equal(menu(url).items![0].url, url);
  }
});

test("an HTTP menu item refuses javascript:, data:, vbscript: and file: links", () => {
  for (const url of ["javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,<script>alert(2)</script>", "vbscript:msgbox(1)", "file:///etc/passwd"]) {
    assert.throws(() => menu(url), (e) => e instanceof WriteError && e.status === 400, url);
  }
});

test("a stored HTTP item with a script link is served without its URL", () => {
  assert.equal(menuItemUrl(item("javascript:alert(1)"), new Map(), "00000000-0000-0000-0000-000000000000"), null);
  assert.equal(menuItemUrl(item("https://example.com/help"), new Map(), "00000000-0000-0000-0000-000000000000"), "https://example.com/help");
});
