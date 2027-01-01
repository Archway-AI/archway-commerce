import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GeneralForm } from "../../src/app/(admin)/settings/general/general-form.tsx";
import { SenderForm } from "../../src/app/(admin)/settings/notifications/sender-form.tsx";
import { NotificationsList } from "../../src/app/(admin)/settings/notifications/notifications-list.tsx";
import Events from "../../src/app/(admin)/settings/customer-events/page.tsx";
import Fields from "../../src/app/(admin)/settings/custom-data/page.tsx";
import type { SaveOutcome } from "../../src/components/settings-kit.tsx";
import type { NotificationView } from "../../src/lib/engine-types.ts";

const state = vi.hoisted(() => ({
  outcome: null as SaveOutcome | null,
  role: "staff",
  read: vi.fn<(path: string) => unknown>(),
  submit: vi.fn(),
  discard: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/settings",
  useRouter: () => ({ refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("../../src/lib/principal.ts", () => ({
  requireServerSession: () => ({ principal: { role: state.role, timezone: "UTC" } }),
}));
vi.mock("../../src/lib/engine.ts", () => ({
  engineOrgFetch: (_session: unknown, path: string) => state.read(path),
}));
vi.mock("../../src/components/settings-kit.tsx", async (original) => ({
  ...await original<typeof import("../../src/components/settings-kit.tsx")>(),
  useSettingsForm: (values: object) => ({
    values, fieldErrors: {}, outcome: state.outcome, dirty: true, busy: false,
    submit: state.submit, discard: state.discard,
  }),
}));

beforeEach(() => {
  state.outcome = null;
  state.role = "staff";
  state.read.mockReset();
});

function general(outcome: SaveOutcome | null) {
  state.outcome = outcome;
  return html(createElement(GeneralForm, {
    shop: {
      name: "Orchard", email: null, contactEmail: null, ianaTimezone: "UTC", address: null, currencyCode: "USD",
      countryCode: "US", unitSystem: "METRIC_SYSTEM", weightUnit: "GRAMS", version: 1,
      currencyFormats: { moneyFormat: "", moneyWithCurrencyFormat: "", moneyInEmailsFormat: "", moneyWithCurrencyInEmailsFormat: "" },
      orderNumberFormatPrefix: "", orderNumberFormatSuffix: "",
    },
    checkout: { shippingPhone: "OPTIONAL", autoFulfill: "NONE", autoArchive: false, version: 1 },
    countries: [], zones: [{ value: "UTC", label: "UTC" }],
  }));
}

describe("General after a settings response", () => {
  it("disables further edits on an explicit owner denial while keeping Discard and the reason", () => {
    const output = general({ kind: "error", code: "owner_required", message: "Ask the owner.", fields: {} });
    expect(output).toContain("Only the store owner");
    expect(output).toContain("Ask the owner.");
    expect(output).toMatch(/<fieldset[^>]*\sdisabled=""[^>]*>.*Store contact details/s);
    expect(output).toMatch(/<button(?=[^>]*\sdisabled="")(?=[^>]*data-archway-action="cm.shop.update")/);
    expect(output).toMatch(/<button(?![^>]*\sdisabled="")[^>]*>Discard<\/button>.*<fieldset/s);
    expect(output).not.toContain("were saved");
    expect(state.submit).not.toHaveBeenCalled();
  });

  it("keeps the partial result visible when only order processing failed", () => {
    const output = general({ kind: "error", code: "owner_required", applied: ["name"], message: "Owner only", fields: {} });
    expect(output).toContain("Your store details were saved. Order processing was not saved.");
    expect(output).toContain("Discard removes only your unsaved changes.");
  });

  it("does not infer owner access from a role, message, approval request or conflict", () => {
    const error = general({ kind: "error", message: "owner_required", fields: {} });
    expect(error).not.toMatch(/<fieldset[^>]*\sdisabled=""/);
    expect(general(null)).not.toMatch(/<fieldset[^>]*\sdisabled=""/);
    expect(general({ kind: "approval", requestId: "sample" })).toContain('href="/approvals/sample"');
    expect(general({ kind: "conflict" })).toContain(">Reload<");
  });
});

describe("Notifications", () => {
  it("keeps the sender and original delivery destination separate from template editing", () => {
    const output = html(createElement(SenderForm, { sender: { senderName: "Orchard", senderAddress: "hello@example.test" } }));
    expect(output).toContain('href="/settings/archway/email"');
    expect(output).toContain("Customer emails come from this name and address.");
    expect(output).toContain('value="hello@example.test"');
  });

  it("uses returned templates only and keeps fallback, customization, edited and preview states", () => {
    const template: NotificationView = {
      handle: "order_confirmation", title: "Order confirmation", description: "Sample", category: "customer",
      group: "Orders", topic: "orders/create", canDisable: true, enabled: true, customized: true, subject: "",
      body: "", bodyEditable: false, customBodyKept: false, defaultSubject: "", defaultBody: "",
      variables: [], version: 1, updatedAt: "2026-01-01T00:00:00Z", updatedBy: null, recentOpsNotice: null,
    };
    const output = html(createElement(NotificationsList, { notifications: [
      template,
      { ...template, handle: "shipping_confirmation", enabled: false },
      { ...template, handle: "gift_card_created", topic: null },
      { ...template, handle: "custom/staff", category: "staff", recentOpsNotice: {
        id: "notice", errorMessage: "Synthetic", outboxId: null, createdAt: "2026-01-01T00:00:00Z",
      } },
    ] }));
    for (const expected of ["Orders", "Shipping", "Accounts and checkout", "Fallback alert", "Customized", "Edited ", "Preview only", "Staff · ", ">Off<", ">On<"]) {
      expect(output).toContain(expected);
    }
    expect(output).toContain('href="/settings/notifications/custom%2Fstaff"');
    expect(output).not.toContain("/settings/notifications/order_refund");
    expect(output.match(/href="\/settings\/notifications\/order_confirmation"/g)).toHaveLength(1);
  });
});

describe("Existing store reads", () => {
  function events() {
    state.read.mockReturnValueOnce({ ok: true, data: {
      assumeConsent: true, events: [{ name: "checkout_completed", count: 1234 }],
      customPixels: { supported: true },
      pixels: [{ id: "vendor", name: "Provider", status: "connected", privacy: { analytics: true } }],
    } }).mockReturnValueOnce({ ok: true, data: {
      limit: 2, pixels: [{ id: "sample", name: "Cart", status: "disconnected", kind: "custom", privacy: { marketing: true }, allowedDomains: [] }],
    } });
  }

  it("staff see accurate consent, readable event names and unknown counts without editing links", async () => {
    events();
    const output = html(await Events());
    expect(state.read.mock.calls).toEqual([["/customer-events"], ["/custom-pixels"]]);
    for (const label of ["Needs analytics and marketing consent", "Disconnected", "Order completed", "1,234", "Event count for the last 7 days is unknown.", "test setup"]) {
      expect(output).toContain(label);
    }
    expect(output).not.toContain("No events yet.");
    expect(output).not.toContain("/settings/customer-events/pixels/");
  });

  it("keeps existing owner destinations and stops on a denied settings view", async () => {
    state.role = "owner";
    events();
    const output = html(await Events());
    expect(output).toContain('href="/settings/customer-events/pixels/sample"');
    expect(output).toContain('href="/settings/customer-events/pixels/new"');
    state.role = "agent";
    state.read.mockClear();
    expect(html(await Events())).toContain("Agent credentials cannot");
    expect(state.read).not.toHaveBeenCalled();
  });

  it("distinguishes pinned position zero, no fields and unavailable use counts", async () => {
    const product = { name: "Size", type: "volume", ownerType: "PRODUCT", pinnedPosition: 0, id: "first", metafieldsCount: 0 };
    state.read.mockReturnValueOnce({ ok: true, data: { definitions: [
      product, { ...product, id: "second", name: "Height", pinnedPosition: null, metafieldsCount: null },
    ] } }).mockReturnValueOnce({ ok: true, data: { definitions: [] } });
    const output = html(await Fields({ searchParams: Promise.resolve({}) }));
    expect(state.read.mock.calls).toEqual([["/metafield-definitions"], ["/metaobject-definitions"]]);
    expect(output).toContain("2 fields");
    expect(output).toContain("No fields");
    expect(output).toContain('href="/settings/custom-data/metafields/products/first"');
    expect(output).toContain(">0<");
    expect(output).toContain(">—<");
    expect(output.match(/>Pinned</g)).toHaveLength(1);
    expect(output).toMatch(/whitespace-nowrap[^>]*>Used in</);
  });

  it("does not claim there are no fields after a failed read", async () => {
    state.read.mockReturnValue({ ok: false });
    const output = html(await Fields({ searchParams: Promise.resolve({}) }));
    expect(output).toContain("Metafield definitions could not be loaded");
    expect(output).toContain("Metaobject definitions could not be loaded");
    expect(output).not.toContain("No fields");
    expect(output).not.toContain("Product fields");
  });
});
