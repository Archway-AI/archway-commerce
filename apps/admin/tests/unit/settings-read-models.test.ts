import { createElement } from "react";
import { renderToStaticMarkup as html } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GeneralForm } from "../../src/app/(admin)/settings/general/general-form.tsx";
import { SenderForm } from "../../src/app/(admin)/settings/notifications/sender-form.tsx";
import { NotificationsList } from "../../src/app/(admin)/settings/notifications/notifications-list.tsx";
import Events from "../../src/app/(admin)/settings/customer-events/page.tsx";
import Fields from "../../src/app/(admin)/settings/custom-data/page.tsx";
import { unknownOutcomeMessage } from "../../src/lib/settings-write.ts";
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
  it("keeps the returned error, Save and Discard available without inferring owner access", () => {
    const output = general({ kind: "error", message: "We could not save your changes.", fields: {} });
    expect(output).toContain("We could not save your changes.");
    expect(output).not.toContain("Only the store owner");
    expect(output).not.toMatch(/<fieldset[^>]*\sdisabled=""/);
    expect(output).toMatch(/<button(?![^>]*\sdisabled="")[^>]*data-archway-action="cm.shop.update"/);
    expect(output).toMatch(/<button(?![^>]*\sdisabled="")[^>]*>Discard<\/button>.*<fieldset/s);
    expect(output).not.toContain("were saved");
    expect(state.submit).not.toHaveBeenCalled();
  });

  it("distinguishes saved store details from an unconfirmed order processing change", () => {
    const message = unknownOutcomeMessage(false);
    const output = general({ kind: "error", applied: ["name"], message, fields: {} });
    expect(output).toContain("Your store details were saved.");
    expect(output).toContain("Order processing</p><p>" + message);
    expect(output).toContain("Discard removes only your unsaved changes.");
    expect(output).not.toContain("Order processing was not saved.");
  });

  it("keeps approval and conflict recovery available", () => {
    expect(general(null)).not.toMatch(/<fieldset[^>]*\sdisabled=""/);
    expect(general({ kind: "approval", requestId: "sample" })).toContain('href="/approvals/sample"');
    expect(general({ kind: "conflict" })).toContain(">Reload<");
  });
});

describe("Notifications", () => {
  it("keeps the sender and original delivery destination separate from template editing", () => {
    const output = html(createElement(SenderForm, { sender: { senderName: "Orchard", senderAddress: "hello@example.test" } }));
    expect(output).toContain('aria-label="Sender"');
    expect(output).toContain('href="/settings/archway/email"');
    expect(output).toContain("Customer emails come from this name and address.");
    expect(output).toContain('value="hello@example.test"');
  });

  const template: NotificationView = {
    handle: "order_confirmation", title: "Order confirmation", description: "Sample", category: "customer",
    group: "Orders", topic: "orders/create", canDisable: true, enabled: true, customized: true, subject: "",
    body: "", bodyEditable: false, customBodyKept: false, defaultSubject: "", defaultBody: "",
    variables: [], version: 1, updatedAt: "2026-01-01T00:00:00Z", updatedBy: null, recentOpsNotice: null,
  };

  it("leaves routine rows under More but never hides an off template there", () => {
    const additional = { ...template, handle: "order_edit", title: "Order edited", customized: false };
    const routine = html(createElement(NotificationsList, { notifications: [additional] }));
    expect(routine).toMatch(/<details[^>]*>.*More.*Order edited.*<\/details>/s);
    const output = html(createElement(NotificationsList, { notifications: [
      { ...additional, enabled: false }, { ...template, handle: "out_for_delivery" },
    ] }));
    expect(output).not.toContain("<details");
    expect(output).toContain('aria-label="Search email templates"');
    expect(output).toContain("Customized or disabled");
    expect(output).toMatch(/Order edited.*>Off</s);
    expect(output).toContain("Sent when the carrier marks the shipment out for delivery");
  });

  it("uses returned templates only and keeps fallback, customization, edited and preview states", () => {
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
    expect(output).not.toContain("<details");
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
    for (const label of ["Needs analytics and marketing consent", "Not connected", "Order completed", "1,234", "Event count for the last 7 days is unknown.", "test setup"]) {
      expect(output).toContain(label);
    }
    expect(output).toContain('aria-label="About Provider pixels"');
    expect(output).not.toContain("No events yet.");
    expect(output).not.toContain("/settings/customer-events/pixels/");
  });

  it("shows allowed domains on the pixel row even without a provider pixel", async () => {
    state.read.mockReturnValueOnce({ ok: true, data: {
      events: [], customPixels: { supported: true }, pixels: [],
    } }).mockReturnValueOnce({ ok: true, data: {
      limit: 2, pixels: [{ id: "tag", name: "Tag manager", kind: "gtm", status: "disconnected",
        gtm: { containerId: "GTM-SAMPLE" }, privacy: {}, allowedDomains: ["events.example.test", "tags.example.test"] }],
    } });
    const output = html(await Events());
    expect(output).not.toContain("<details");
    expect(output).toMatch(/Tag manager.*GTM-SAMPLE · Reaches events\.example\.test, tags\.example\.test.*Not connected.*<\/tr>/s);
    expect(output).toContain("No events received in the last 7 days.");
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
