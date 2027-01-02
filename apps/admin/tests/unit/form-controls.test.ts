import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { Button } from "../../src/components/ui/button.tsx";
import { Input, Label, Textarea } from "../../src/components/ui/input.tsx";

test("a named action without a type still submits the associated form", () => {
  const html = renderToStaticMarkup(h(Button, { form: "draft", name: "intent", value: "save" }, "Save"));
  expect(html).toContain('type="submit"');
  expect(html).toContain('form="draft"');
  expect(html).toContain('name="intent"');
  expect(html).toContain('value="save"');
  expect(html).toContain('data-variant="primary"');
});

test("reset, disabled and non-submitting actions retain their native behavior", () => {
  const reset = renderToStaticMarkup(h(Button, { variant: "outline", type: "reset", disabled: true }, "Reset"));
  expect(reset).toContain('type="reset"');
  expect(reset).toContain(" disabled");
  expect(reset).toContain('data-variant="secondary"');
  const cancel = renderToStaticMarkup(h(Button, { variant: "ghost", size: "icon", type: "button", "aria-label": "Cancel" }));
  expect(cancel).toContain('type="button"');
  expect(cancel).toContain('aria-label="Cancel"');
  expect(cancel).toContain("max-sm:min-h-11");
  expect(cancel).toContain("max-sm:min-w-11");
});

test("a child link remains a single anchor without adding a submit control", () => {
  const html = renderToStaticMarkup(h(Button, { asChild: true }, h("a", { href: "/orders" }, "Orders")));
  expect(html).toMatch(/^<a [^>]*href="\/orders"[^>]*>Orders<\/a>$/);
  expect(html).not.toContain("type=");
});

test("field labels, validation, notes and caller overrides survive the shared styles", () => {
  const html = renderToStaticMarkup(h("form", null,
    h(Label, { htmlFor: "reference" }, "Reference"),
    h(Input, { id: "reference", name: "ref", defaultValue: "sample", "aria-invalid": true, "aria-describedby": "error", className: "h-12" }),
    h("span", { id: "error" }, "Already taken"),
    h(Textarea, { name: "notes", defaultValue: "Sample note" }),
  ));
  expect(html).toContain('for="reference"');
  expect(html).toContain('id="reference"');
  expect(html).toContain('name="ref"');
  expect(html).toContain('value="sample"');
  expect(html).toContain('aria-invalid="true"');
  expect(html).toContain('aria-describedby="error"');
  expect(html).toContain("h-12");
  expect(html).not.toContain(" h-9 ");
  expect(html).toMatch(/<textarea [^>]*name="notes"[^>]*>Sample note<\/textarea>/);
});
