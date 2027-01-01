import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SimpleSelect } from "../../src/components/ui/select.tsx";

const render = (props: Partial<Parameters<typeof SimpleSelect>[0]>) =>
  renderToStaticMarkup(createElement(SimpleSelect, {
    options: [{ value: "", label: "All plans" }, { value: "monthly", label: "Every month" }],
    value: "monthly",
    onValueChange: () => {},
    ...props,
  }));

describe("SimpleSelect", () => {
  it("names the trigger and renders its current option and error association before opening", () => {
    const html = render({ id: "frequency", ariaLabel: "Billing interval", invalid: true, describedBy: "hint error" });
    const button = html.match(/<button\b[^>]*>.*?<\/button>/s)?.[0];
    expect(button).toContain('id="frequency"');
    expect(button).toContain('aria-label="Billing interval"');
    expect(button).toContain('aria-invalid="true"');
    expect(button).toContain('aria-describedby="hint error"');
    expect(button).toContain(">Every month<");
  });

  it("distinguishes an empty option from a missing value and preserves the posted value", () => {
    const empty = render({ name: "plan", value: "" });
    expect(empty).toContain(">All plans<");
    expect(empty.match(/<input\b[^>]+>/)?.[0]).toContain('value=""');
    const blank = render({ name: "plan", value: "", options: [], placeholder: "Choose a plan" });
    expect(blank).toContain(">Choose a plan<");
    expect(blank).not.toContain("Current value unavailable");
    const unknown = render({ name: "plan", value: "removed", disabled: true, placeholder: "Choose a plan" });
    expect(unknown).toContain(">Current value unavailable<");
    expect(unknown).not.toContain(">Choose a plan<");
    expect(unknown).not.toContain(">Every month<");
    expect(unknown.match(/<button\b[^>]*>/)?.[0]).toContain("disabled");
    expect(unknown.match(/<input\b[^>]+>/)?.[0]).toContain('value="removed"');
    expect(unknown).not.toContain("aria-invalid=");
  });

  it("keeps a dense desktop override and the mobile minimum", () => {
    const html = render({ className: "h-7 text-xs" });
    expect(html).toContain("h-7");
    expect(html).not.toContain("h-9");
    expect(html).toContain("max-sm:min-h-11");
  });
});
