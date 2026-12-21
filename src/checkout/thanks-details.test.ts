// The thank-you page's Order details (.details) with a long email: the columns may shrink below their content and a value that cannot fit wraps,
// so the card never overflows.
// A value wraps only where it must (break-word), not at any character (anywhere), and on a wide screen the contact row spans both columns, so an
// ordinary email stays on one line on a desktop.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { contrast, inkOn, type Hex } from "./theme.ts";

const css = readFileSync(new URL("./assets/checkout.css", import.meta.url), "utf8");
const rule = (selector: string, within = css) => new RegExp(`(?:^|\\n)\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`).exec(within)?.[1] ?? "";

test("Order details columns shrink and a long value wraps", () => {
  assert.match(rule(".details"), /grid-template-columns: minmax\(0, 1fr\)/);
  assert.match(rule(".details dd"), /overflow-wrap: break-word/);
  assert.doesNotMatch(rule(".details dd"), /anywhere/);
  const wide = /@media[^{]*\{([\s\S]*?\n)\}/g;
  const columns = [...css.matchAll(wide)].map((m) => rule(".details", m[1])).filter(Boolean);
  assert.ok(columns.length > 0 && columns.every((c) => /repeat\(2, minmax\(0, 1fr\)\)/.test(c)), "two columns on a wide screen, each able to shrink");
  const contact = [...css.matchAll(wide)].map((m) => rule(".details > .contact", m[1])).filter(Boolean);
  assert.ok(contact.length > 0 && contact.every((c) => /grid-column: 1 \/ -1/.test(c)), "the contact row takes the whole width on a wide screen");
});

// A support block's link is a secondary button: its ink is chosen against its own fill (theme.ts inkOn), not the accent. On a dark #141414 page with a
// #E00000 accent, accent text on the page fell to about 4.1:1; the secondary ink on the secondary fill keeps WCAG AA (4.5:1) on light and dark themes.
test("the support block link uses the secondary button's fill, ink and border, not accent text", () => {
  const support = rule(".block-support");
  assert.match(support, /background: var\(--secondary, var\(--paper\)\)/);
  assert.match(support, /color: var\(--secondary-ink, var\(--link, var\(--accent\)\)\)/);
  assert.match(support, /border: 1px solid var\(--secondary-border, var\(--line\)\)/);
  assert.doesNotMatch(support, /color: var\(--accent\)|currentColor/);
  assert.ok(contrast("#E00000", "#141414") < 4.5, "the old accent-on-dark pairing is below AA");
  for (const fill of ["#141414", "#FFFFFF", "#E00000"]) {
    assert.ok(contrast(inkOn(fill as Hex), fill) >= 4.5, `secondary ink on ${fill} meets AA`);
  }
});
