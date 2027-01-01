// Check labels in server-rendered customer components and keep IDs and versions hidden.
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { emptyAddress, type CustomerRecord } from "../../src/lib/customer-form-helpers.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }) }));

const { CustomerForm } = await import("../../src/app/(admin)/customers/customer-form.tsx");
const { AddressFields, CheckboxField, SwitchField } = await import("../../src/app/(admin)/customers/customer-ui.tsx");
const { AddressBook } = await import("../../src/app/(admin)/customers/[id]/address-book.tsx");
const { ConsentTaxCard, EmailConsentDialog } = await import("../../src/app/(admin)/customers/[id]/consent-tax-card.tsx");
const { AccountCard } = await import("../../src/app/(admin)/customers/[id]/account-card.tsx");
const { PrivacyActions } = await import("../../src/app/(admin)/customers/[id]/customer-actions.tsx");

const ID = "01950000-0000-7000-8000-0000000000aa";
const ADDRESS_ID = "01950000-0000-7000-8000-0000000000bb";

const CUSTOMER: CustomerRecord = {
  id: ID,
  version: 7342,
  email: "ada@example.com",
  firstName: "Ada",
  lastName: "Lovelace",
  phone: "+14155550123",
  locale: "fr-CA",
  tags: ["vip", "wholesale"],
  note: "Prefers email",
  taxExempt: true,
  taxExemptions: ["US_TX_RESELLER_EXEMPTION"],
  state: "INVITED",
  accountInvitedAt: "2026-12-01T10:00:00.000Z",
  verifiedEmail: false,
  acceptsMarketing: true,
  emailMarketingConsent: { marketingState: "SUBSCRIBED", consentUpdatedAt: "2026-12-01T10:00:00.000Z", source: "admin" },
  smsMarketingConsent: { marketingState: "SUBSCRIBED", marketingOptInLevel: "CONFIRMED_OPT_IN", consentUpdatedAt: "2026-12-02T10:00:00.000Z", source: "admin" },
  addresses: [],
  createdAt: "2026-11-01T10:00:00.000Z",
};

// React marks text boundaries in server output with comments; take them out so the text reads as a merchant sees it.
const render = (el: Parameters<typeof renderToString>[0]) => renderToString(el).replaceAll("<!-- -->", "");

describe("customer form", () => {
  it("shows the create layout with the address block and no save bar", () => {
    const html = render(createElement(CustomerForm, { mode: "create" }));
    for (const text of ["Customer overview", "Marketing", "Default address", "Tax settings", "Notes", "Tags", "Collect tax", "Customer agreed to receive marketing emails", "Customer agreed to receive SMS marketing texts", "Country/region"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("Unsaved changes");
  });

  it("keeps the original consent and country defaults and groups extra address fields after the postal code", () => {
    const html = render(createElement(CustomerForm, { mode: "create" }));
    const checks = html.match(/<input[^>]+type="checkbox"[^>]*>/g) ?? [];
    expect(checks).toHaveLength(2);
    expect(checks.join("")).not.toContain("checked");
    expect(checks[1]).toContain("disabled");
    expect(html).toContain("Add a phone number in international format to turn this on.");
    expect(html).toMatch(/role="switch"[^>]*aria-checked="true"/);
    expect(html).toMatch(/<option[^>]*value=""[^>]*selected[^>]*>Select a country or region/);
    expect(html.indexOf("Postal code")).toBeGreaterThan(html.indexOf("Street and number"));
    expect(html.indexOf("More address details")).toBeGreaterThan(html.indexOf("Postal code"));
    expect(html.indexOf("Company")).toBeGreaterThan(html.indexOf("More address details"));
    expect(html.indexOf("Tax settings")).toBeGreaterThan(html.indexOf("More address details"));
  });

  it("summarizes hidden address fields without repeating the recipient or contact details", () => {
    const html = render(createElement(AddressFields, {
      compact: true,
      values: { ...emptyAddress(), firstName: "Sample", company: "   ", address2: "Unit 4" },
      onChange: () => {},
      errors: {},
      countries: [],
      loaded: true,
    }));
    const summary = html.match(/<summary[^>]*>(.*?)<\/summary>/s)?.[1];
    expect(summary).toContain("More address details (2 filled in)");
    expect(summary).toContain("Recipient, company, apartment and phone");
    expect(summary).not.toMatch(/Sample|Unit 4/);
  });

  it("keeps address edits on the customer page without copying the saved address into the edit form", () => {
    const customer = {
      ...CUSTOMER,
      addresses: [{
        id: ADDRESS_ID, firstName: null, lastName: null, company: null, address1: "56 Sample Lane",
        address2: null, city: "Ottawa", provinceCode: "ON", countryCode: "CA", zip: "K1A 0B1", phone: null, isDefault: true,
      }],
    };
    const html = render(createElement(CustomerForm, { mode: "edit", customer }));
    expect(html).toContain("Manage the default address under Addresses on the customer page.");
    expect(html).not.toContain("56 Sample Lane");
    expect(html).not.toContain(ADDRESS_ID);
    expect(html).not.toContain("Street and number");
    expect(html).toMatch(/role="switch"[^>]*aria-checked="false"/);
    expect(html).toContain("SMS opt-in level");
    expect(html.match(/<input[^>]+type="checkbox"[^>]*checked/g)).toHaveLength(2);
  });

  it("exposes both field errors and guidance to users of the tax switch and consent checkbox", () => {
    const props = { label: "Setting", checked: true, onChange: vi.fn(), error: "Check this value." };
    const fields = [
      render(createElement(SwitchField, { ...props, description: "Guidance" })),
      render(createElement(CheckboxField, { ...props, hint: "Guidance" })),
    ];
    for (const html of fields) {
      expect(html).toContain('aria-invalid="true"');
      const ids = html.match(/aria-describedby="([^"]+)"/)?.[1]?.split(" ") ?? [];
      expect(ids).toHaveLength(2);
      for (const id of ids) expect(html).toContain(`id="${id}"`);
      expect(html).toContain("Guidance");
      expect(html).toContain("Check this value.");
    }
  });

  it("shows the edit layout filled in, without the address block, the id or the version", () => {
    const html = render(createElement(CustomerForm, { mode: "edit", customer: CUSTOMER }));
    expect(html).toContain("ada@example.com");
    expect(html).toContain("Lovelace");
    expect(html).toContain("Remove tag vip");
    expect(html).not.toContain("Default address");
    expect(html).not.toContain(ID);
    expect(html).not.toContain("7342");
    expect(html).not.toContain("Unsaved changes");
  });
});

describe("address book", () => {
  const addresses = [
    { id: ADDRESS_ID, firstName: "Ada", lastName: "Lovelace", company: "Analytical Engines", address1: "1 Main St", address2: null, city: "Ottawa", provinceCode: "ON", countryCode: "CA", zip: "K1A 0B1", phone: "+16135550100", isDefault: true },
    { id: "01950000-0000-7000-8000-0000000000cc", firstName: null, lastName: null, company: null, address1: "9 Rue Neuve", address2: null, city: "Paris", provinceCode: null, countryCode: "FR", zip: "75001", phone: null, isDefault: false },
  ];

  it("lists each address with a Default badge and an actions menu, with no ids", () => {
    const html = render(createElement(AddressBook, { customerId: ID, addresses }));
    for (const text of ["Addresses", "Add address", "Ada Lovelace", "Analytical Engines", "Ottawa, ON K1A 0B1", "Canada", "France", "Default", "Actions for Ada Lovelace"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain(ADDRESS_ID);
    expect(html).not.toContain(ID);
  });

  it("says so when there are no addresses", () => {
    expect(render(createElement(AddressBook, { customerId: ID, addresses: [] }))).toContain("no saved addresses");
  });
});

describe("marketing and tax card", () => {
  it("shows consent badges, the tax switch and the exemption chips in words", () => {
    const html = render(
      createElement(ConsentTaxCard, {
        customerId: ID,
        version: 7342,
        email: CUSTOMER.email,
        phone: CUSTOMER.phone,
        emailConsent: CUSTOMER.emailMarketingConsent,
        smsConsent: CUSTOMER.smsMarketingConsent,
        taxExempt: true,
        taxExemptions: CUSTOMER.taxExemptions,
      }),
    );
    for (const text of ["Marketing and tax", "Subscribed", "Update email consent", "Opt-in level: Confirmed opt-in", "Update SMS consent", "Collect tax", "US, TX: reseller exemption", "Only the Collect tax switch changes prices"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("US_TX_RESELLER_EXEMPTION");
    expect(html).not.toContain(ID);
    expect(html).not.toContain("7342");
    expect(html).not.toContain("min-w-56");
    expect(html).toContain('data-archway-action="cm.customers.record_marketing_consent"');
  });

  it("turns SMS consent off and explains why when there is no phone number", () => {
    const html = render(
      createElement(ConsentTaxCard, {
        customerId: ID,
        version: 1,
        email: CUSTOMER.email,
        phone: null,
        emailConsent: { marketingState: "NOT_SUBSCRIBED", consentUpdatedAt: null },
        smsConsent: null,
        taxExempt: false,
        taxExemptions: [],
      }),
    );
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Update SMS consent/);
    expect(html).toContain("international format");
    expect(html).toContain("Not subscribed");
    expect(html).toContain("Update email consent");
    expect(html).not.toContain(">Subscribe<");
    expect(html).not.toContain("Mark subscribed");
    expect(html).not.toContain("Mark unsubscribed");
  });

  it("renders EmailConsentDialog with Subscribed and Unsubscribed options and governed action marker", () => {
    const html = render(
      createElement(EmailConsentDialog, {
        current: { marketingState: "NOT_SUBSCRIBED", consentUpdatedAt: null },
        onClose: () => undefined,
        onSave: async () => ({ kind: "ok" as const, status: 200, data: null }),
      }),
    );
    expect(html).toContain("Update email consent");
    expect(html).toContain('value="subscribed"');
    expect(html).toContain("Subscribed");
    expect(html).toContain('value="unsubscribed"');
    expect(html).toContain("Unsubscribed");
    expect(html).toContain('data-archway-action="cm.customers.record_marketing_consent"');
  });

  it("opens EmailConsentDialog with no state preselected and Save disabled", () => {
    for (const current of [
      { marketingState: "NOT_SUBSCRIBED", consentUpdatedAt: null },
      { marketingState: "UNSUBSCRIBED", consentUpdatedAt: "2026-12-01T10:00:00.000Z" },
      { marketingState: "SUBSCRIBED", consentUpdatedAt: "2026-12-01T10:00:00.000Z" },
    ]) {
      const html = render(
        createElement(EmailConsentDialog, {
          current,
          onClose: () => undefined,
          onSave: async () => ({ kind: "ok" as const, status: 200, data: null }),
        }),
      );
      expect(html).toMatch(/<option[^>]*value=""[^>]*selected/);
      expect(html).not.toMatch(/<option[^>]*value="subscribed"[^>]*selected/);
      expect(html).not.toMatch(/<option[^>]*value="unsubscribed"[^>]*selected/);
      expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled[^>]*>Save<\/button>/);
    }
  });
});

describe("account card", () => {
  it("offers an invite while the account is not enabled", () => {
    const html = render(createElement(AccountCard, { customerId: ID, state: "DISABLED", accountInvitedAt: null, email: CUSTOMER.email }));
    expect(html).toContain("Account not created");
    expect(html).toContain("Send account invite");
  });

  it("says Invited and offers to resend", () => {
    const html = render(createElement(AccountCard, { customerId: ID, state: "INVITED", accountInvitedAt: CUSTOMER.accountInvitedAt, email: CUSTOMER.email }));
    expect(html).toContain("Invited");
    expect(html).toContain("Resend account invite");
  });

  it("hides the invite button once the account is enabled", () => {
    const html = render(createElement(AccountCard, { customerId: ID, state: "ENABLED", accountInvitedAt: null, email: CUSTOMER.email }));
    expect(html).toContain("Account enabled");
    expect(html).not.toContain("account invite");
  });
});

describe("privacy requests card", () => {
  it("shows empty state and both privacy actions for an owner when no requests exist", () => {
    const html = render(createElement(PrivacyActions, { customerId: ID, principalName: "Olive Owner", requests: [], canManagePrivacy: true, timeZone: "UTC" }));
    expect(html).toContain("Privacy requests");
    expect(html).toContain("No privacy requests");
    expect(html).toContain("Record data request");
    expect(html).toContain("Redact customer");
    expect(html).toContain("Audit reason");
    expect(html).not.toContain("Only an owner can record a data request or redact personal data.");
    expect(html).not.toContain(ID);
  });

  it("lists recorded privacy requests without exposing request ids", () => {
    const reqId = "01950000-0000-7000-8000-0000000000dd";
    const html = render(
      createElement(PrivacyActions, {
        customerId: ID,
        principalName: "Olive Owner",
        canManagePrivacy: true,
        requests: [
          {
            id: reqId,
            kind: "data_request",
            requestedBy: "Olive Owner",
            reason: "Ticket #42",
            requestedAt: "2026-12-06T12:00:00.000Z",
            completedAt: "2026-12-06T12:00:00.000Z",
          },
        ],
        timeZone: "UTC",
      }),
    );
    expect(html).toContain("Data export recorded");
    expect(html).toContain("Olive Owner");
    expect(html).toContain("Ticket #42");
    expect(html).not.toContain("No privacy requests");
    expect(html).not.toContain(reqId);
  });

  it("hides privacy mutation controls and shows owner-only notice when canManagePrivacy is false or omitted", () => {
    const reqId = "01950000-0000-7000-8000-0000000000de";
    const emptyStaffHtml = render(createElement(PrivacyActions, { customerId: ID, principalName: "Sam Staff", requests: [], canManagePrivacy: false, timeZone: "UTC" }));
    for (const html of [
      emptyStaffHtml,
      render(createElement(PrivacyActions, { customerId: ID, principalName: "Sam Staff", requests: [], timeZone: "UTC" })),
    ]) {
      expect(html).toContain("No privacy requests");
      expect(html).toContain("Only an owner can record a data request or redact personal data.");
      expect(html).not.toContain("Record data request");
      expect(html).not.toContain("Redact customer");
      expect(html).not.toContain("Audit reason");
    }

    const withRequestsHtml = render(
      createElement(PrivacyActions, {
        customerId: ID,
        principalName: "Sam Staff",
        canManagePrivacy: false,
        requests: [
          {
            id: reqId,
            kind: "data_request",
            requestedBy: "Olive Owner",
            reason: "Ticket #99",
            requestedAt: "2026-12-06T12:00:00.000Z",
            completedAt: "2026-12-06T12:00:00.000Z",
          },
        ],
        timeZone: "UTC",
      }),
    );
    expect(withRequestsHtml).toContain("Data export recorded");
    expect(withRequestsHtml).toContain("Ticket #99");
    expect(withRequestsHtml).toContain("Only an owner can record a data request or redact personal data.");
    expect(withRequestsHtml).not.toContain("Record data request");
    expect(withRequestsHtml).not.toContain("Redact customer");
    expect(withRequestsHtml).not.toContain("Audit reason");
    expect(withRequestsHtml).not.toContain(reqId);
  });

  it("shows erased state without mutation buttons when redacted", () => {
    const html = render(createElement(PrivacyActions, { customerId: ID, principalName: "Olive Owner", redacted: true, canManagePrivacy: true, timeZone: "UTC" }));
    expect(html).toContain("Personal data erased.");
    expect(html).not.toContain("Record data request");
    expect(html).not.toContain("Redact customer");
    expect(html).not.toContain("Only an owner can record a data request or redact personal data.");
  });
});
