// Check labels in server-rendered customer components and keep IDs and versions hidden.
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { CustomerRecord } from "../../src/lib/customer-form-helpers.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined, refresh: () => undefined }) }));

const { CustomerForm } = await import("../../src/app/(admin)/customers/customer-form.tsx");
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
    for (const text of ["Customer overview", "Marketing", "Default address", "Tax settings", "Notes", "Tags", "Collect tax", "Customer agreed to get marketing emails", "Customer agreed to get marketing texts", "Country", "Only you and other staff can see notes"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("Unsaved changes");
  });

  it("shows the edit layout filled in, with the default address, the id or the version", () => {
    const html = render(createElement(CustomerForm, { mode: "edit", customer: CUSTOMER }));
    expect(html).toContain("ada@example.com");
    expect(html).toContain("Lovelace");
    expect(html).toContain("Remove tag vip");
    expect(html).toContain("Default address");
    expect(html).toContain(`href="/customers/${ID}#address-book"`);
    expect(html.replace(/<[^>]+>/g, "")).not.toContain(ID);
    expect(html).not.toContain("7342");
    expect(html).not.toContain("Unsaved changes");
  });
});

describe("address book", () => {
  const addresses = [
    { id: ADDRESS_ID, firstName: "Ada", lastName: "Lovelace", company: "Analytical Engines", address1: "1 Main St", address2: null, city: "Ottawa", provinceCode: "ON", countryCode: "CA", zip: "K1A 0B1", phone: "+16135550100", isDefault: true },
    { id: "01950000-0000-7000-8000-0000000000cc", firstName: null, lastName: null, company: null, address1: "9 Rue Neuve", address2: null, city: "Paris", provinceCode: null, countryCode: "FR", zip: "75001", phone: null, isDefault: false },
  ];

  it("shows a single default address inline and keeps its actions in the address menu", () => {
    const html = render(createElement(AddressBook, { customerId: ID, addresses: addresses.slice(0, 1) }));
    expect(html).toContain("1 Main St, Ottawa, ON K1A 0B1, Canada");
    expect(html).toContain("Analytical Engines");
    expect(html).toContain("+16135550100");
    expect(html).toContain("Address actions");
    expect(html).not.toContain(">Default<");
  });

  it("lists each address with a Default badge and an actions menu, with no ids", () => {
    const html = render(createElement(AddressBook, { customerId: ID, addresses }));
    for (const text of ["Address", "Add address", "Ada Lovelace", "Analytical Engines", "Ottawa, ON K1A 0B1", "Canada", "France", "Default", "Actions for Ada Lovelace"]) {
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
  it("shows consent badges, the tax checkbox and the exemption chips in words", () => {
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
    for (const text of ["Marketing and tax", "Subscribed", "Update email consent", "Opt-in level: Confirmed opt-in", "Update SMS consent", "Collect tax", "US, TX: reseller exemption", "Only Collect tax changes prices"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toContain("US_TX_RESELLER_EXEMPTION");
    expect(html).not.toContain(ID);
    expect(html).not.toContain("7342");
    expect(html).not.toContain("min-w-56");
    expect(html).toContain('role="checkbox"');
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
    expect(html).toMatch(/<button[^>]*aria-label="Update SMS consent"[^>]*disabled/);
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
    expect(html).toContain("Erase personal details");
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
      expect(html).not.toContain("Erase personal details");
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
    expect(withRequestsHtml).not.toContain("Erase personal details");
    expect(withRequestsHtml).not.toContain("Audit reason");
    expect(withRequestsHtml).not.toContain(reqId);
  });

  it("shows erased state without mutation buttons when redacted", () => {
    const html = render(createElement(PrivacyActions, { customerId: ID, principalName: "Olive Owner", redacted: true, canManagePrivacy: true, timeZone: "UTC" }));
    expect(html).toContain("Personal details erased.");
    expect(html).not.toContain("Record data request");
    expect(html).not.toContain("Erase personal details");
    expect(html).not.toContain("Only an owner can record a data request or redact personal data.");
  });
});

it("shows customer metrics alongside the credit controls without assuming a zero balance", async () => {
  const { CustomerSummary, StoreCreditCard } = await import("../../src/app/(admin)/customers/[id]/store-credit-card.tsx");
  const summary = {
    customerId: "one", label: "Customer summary", items: [{ label: "Orders", value: 3 }],
    children: createElement(StoreCreditCard, { customerId: "one", customerName: "Example" }),
  };
  const html = renderToString(createElement(CustomerSummary, summary));
  expect(html).toContain("Store credit");
  expect(html).toContain('id="store-credit"');
  expect(html).toContain("Loading store credit");
  expect(html).not.toContain("$0.00");
});

it("starts with just the customer summary and a dash for unavailable credit", async () => {
  const { CustomerSummary } = await import("../../src/app/(admin)/customers/[id]/store-credit-card.tsx");
  const summary = { customerId: undefined, label: "Customer summary", items: [{ label: "Spent", value: null }], children: null };
  const html = renderToString(createElement(CustomerSummary, summary));
  expect(html.match(/Unavailable/g)).toHaveLength(2);
  expect(html).toContain("Store credit");
  expect(html).not.toContain("View credit");
});
