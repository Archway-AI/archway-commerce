import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { SettingsSelect } from "../../src/components/settings-select.tsx";

vi.mock("@archwayai/ui/ui", () => ({
  SelectField: ({ options }: { options: { value: string; label: string; disabled: boolean }[] }) =>
    options.map(option => option.value + "=" + option.label + (option.disabled ? " disabled" : "")).join(", "),
}));

it("keeps every grouped field type selectable by its wire value and respects disabled groups", () => {
  const html = renderToStaticMarkup(createElement(SettingsSelect, null,
      createElement("optgroup", { label: "Text", key: "t" }, createElement("option", { value: "short" }, "Short"), createElement("option", { value: "long" }, "Long")),
      createElement("optgroup", { label: "Numbers", key: "n", disabled: true }, createElement("option", { value: "int" }, "Integer")),
  ));
  expect(html).toContain("short=Text · Short, long=Text · Long, int=Numbers · Integer disabled");
});
