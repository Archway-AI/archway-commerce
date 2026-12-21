import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isTest, sourceFiles, withoutComments } from "../shop/files.ts";
import { escapeHtml, html, raw } from "./html.ts";

/** Files that write entities on purpose and are not escaping text into HTML. */
const NOT_ESCAPERS: Record<string, string> = {
  "src/fulfillment/slip-html.ts": "a sanitizer over markup that keeps the entities it was given: its attribute and text encoders leave & alone, so escapeHtml would double-encode",
  "src/notifications/liquid.ts": "HTML_ENTITIES decodes entities back to text for the plain-text part; escaping goes through esc from src/email/templates.ts",
};

/** Checks shipped source files for hand-rolled HTML escaping outside src/http/html.ts. */
export function findHandRolledHtmlEscapes(files: { path: string; code: string }[]): string[] {
  const problems: string[] = [];
  for (const { path, code } of files) {
    if (path === "src/http/html.ts" || path in NOT_ESCAPERS) continue;
    if (/"&amp;"|"&lt;"|"&gt;"|"&quot;"|'&amp;'|'&lt;'|'&gt;'|'&quot;'/.test(code)) {
      problems.push(`${path}: hand-rolls HTML entity escaping; import escapeHtml or html from src/http/html.ts`);
    }
  }
  return problems;
}

describe("HTML escaping single source of truth", () => {
  test("escapeHtml encodes all five HTML-sensitive characters and html template escapes interpolated values", () => {
    assert.equal(escapeHtml(`a&b<c>"d'`), "a&amp;b&lt;c&gt;&quot;d&#39;");
    assert.equal(String(html`<p title="${`"x"`}">${"<b>hi</b>"}${raw("<i>ok</i>")}</p>`), `<p title="&quot;x&quot;">&lt;b&gt;hi&lt;/b&gt;<i>ok</i></p>`);
  });

  test("no shipped file outside src/http/html.ts hand-rolls HTML escaping", () => {
    const shipped = sourceFiles("src").filter((f) => !isTest(f.path)).map((f) => ({ path: f.path, code: withoutComments(f.text) }));
    assert.deepEqual(findHandRolledHtmlEscapes(shipped), []);
  });
});
