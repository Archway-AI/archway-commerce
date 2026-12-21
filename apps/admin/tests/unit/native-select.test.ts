import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NativeSelect } from "../../src/components/ui/native-select.tsx";

const render = (props: Parameters<typeof NativeSelect>[0]) =>
  renderToStaticMarkup(createElement(NativeSelect, props, createElement("option", { value: "day" }, "Day"), createElement("option", { value: "week" }, "Week")));

describe("NativeSelect", () => {
  it("server-renders one bare select that a GET form submits with its name and default", () => {
    const html = render({ name: "interval", id: "anl-interval", defaultValue: "week", "aria-label": "Group by" });
    expect(html.startsWith("<select ")).toBe(true);
    expect(html).toContain('name="interval"');
    expect(html).toContain('id="anl-interval"');
    expect(html).toContain('aria-label="Group by"');
    expect(html).toContain('<option value="week" selected="">');
  });

  it("draws the dropdown itself and keeps the caller's layout classes", () => {
    const html = render({ className: "mt-1 w-full px-2" });
    expect(html).toContain("appearance-none");
    expect(html).toContain("mt-1 w-full px-2 pr-8");
  });

  it("lets a dense toolbar ask for a shorter control", () => {
    const html = render({ className: "h-7" });
    expect(html).toContain("h-7");
    expect(html).not.toContain("h-8");
  });

  it("leaves a list box to the browser", () => {
    const html = render({ size: 6 });
    expect(html).not.toContain("appearance-none");
    expect(html).not.toContain("h-8");
  });
});
