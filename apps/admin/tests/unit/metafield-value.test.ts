import { expect, it } from "vitest";
import { metafieldValueProblem } from "../../src/lib/metafield-value.ts";

it.each([
  ["number_integer", "-10", "1234567890123456789"],
  ["number_decimal", "-0.5", "3e3"],
  ["date", "2024-02-29", "2025-02-29"],
  ["boolean", "false", "1"],
  ["single_line_text_field", "line", "two\nlines"],
])("checks %s before saving and permits clearing", (type, good, bad) => {
  expect(metafieldValueProblem(type, good)).toBeNull();
  expect(metafieldValueProblem(type, "")).toBeNull();
  expect(metafieldValueProblem(type, bad)).toBeTruthy();
});
