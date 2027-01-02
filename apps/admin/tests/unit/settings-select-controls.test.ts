import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { PrivacySettingsClient } from "../../src/app/(admin)/settings/customer-privacy/privacy-settings-client.tsx";
import { RoutingRuleFields } from "../../src/app/(admin)/settings/payments/routing-rules.tsx";
import { PRIVACY_DEFAULTS } from "../../src/lib/privacy-settings.ts";

vi.mock("next/navigation", () => ({ usePathname: () => "/settings/customer-privacy", useRouter: () => ({}) }));

function dropdowns(html: string) {
  const fields = html.match(/<select\b[^>]*>[\s\S]*?<\/select>/g) ?? [];
  for (const field of fields) {
    expect(field).toContain('data-slot="native-select"');
    expect(field).toContain("max-sm:min-h-11");
    expect(field).toContain("forced-colors:appearance-auto");
  }
  return fields;
}

function selectedValue(field: string) {
  const options = field.match(/<option\b[^>]*>/g) ?? [];
  const selected = options.filter((option) => option.includes(' selected=""'));
  expect(selected).toHaveLength(1);
  return selected[0]?.match(/ value="([^"]*)"/)?.[1];
}

it.each([true, false])("preserves the cookie banner choices and labels with readOnly=%s", (readOnly) => {
  const html = renderToStaticMarkup(createElement(PrivacySettingsClient, {
    initial: { ...PRIVACY_DEFAULTS, bannerEnabled: true, bannerPosition: "bottom_right", bannerTheme: "dark" },
    policyPublished: true,
    readOnly,
  }));
  const fields = dropdowns(html);
  expect(fields).toHaveLength(2);
  for (const [id, value] of [["position", "bottom_right"], ["theme", "dark"]] as const) {
    const name = "privacy-banner-" + id;
    expect(html).toContain(`for="${name}"`);
    const field = fields.find((tag) => tag.includes(`id="${name}"`));
    expect(field).toBeDefined();
    expect(selectedValue(field ?? "")).toBe(value);
    expect(field?.includes(' disabled=""')).toBe(readOnly);
  }
});

it("requires the primary account and keeps fallbacks optional and labelled", () => {
  const html = renderToStaticMarkup(createElement(RoutingRuleFields, {
    targets: [
      { merchantAccountId: "example-A", paymentProvider: "Provider", providerAccountId: "synthetic-1", name: "A", live: false },
      { merchantAccountId: "example-B", paymentProvider: "Provider", providerAccountId: "synthetic-2", name: "B", live: true },
    ],
    draft: { primary: "", first: "", second: "", shippingCountry: "" },
    onDraftChange: () => {},
  }));
  const fields = dropdowns(html);
  expect(fields.map((field) => field.match(/ name="([^"]+)"/)?.[1])).toEqual(["primary", "first", "second", "onInactiveTarget"]);
  expect(fields.map((field) => field.includes(' required=""'))).toEqual([true, false, false, false]);
  for (const [i, field] of fields.slice(0, 3).entries()) {
    expect(selectedValue(field)).toBe("");
    expect(field).toContain(i === 0 ? ">Choose account<" : ">None<");
    expect(field).toContain("Test · Provider · A · example-A");
    expect(field).toContain("Live · Provider · B · example-B");
  }
  expect(fields[3]?.match(/ value="[^"]*"/g)).toEqual([' value="skip_to_next"', ' value="refuse"']);
  expect(html).not.toContain('type="hidden"');
});
