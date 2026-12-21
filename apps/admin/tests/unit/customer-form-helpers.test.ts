import { describe, expect, it } from "vitest";
import {
  accountStatus,
  addTags,
  addressBody,
  addressTouched,
  buildCreateBody,
  buildUpdateBody,
  emailConsentStatus,
  emptyAddress,
  emptyCustomerForm,
  fallbackCountries,
  formatAddressLines,
  formFromCustomer,
  humanizeExemption,
  isFormDirty,
  isVersionConflict,
  localeOptions,
  mapApiErrors,
  mapErrorText,
  mapUserErrors,
  normalizePhone,
  parseTagInput,
  phoneProblem,
  relativeDate,
  samePhone,
  smsConsentStatus,
  validateAddress,
  validateCustomerForm,
  type CustomerRecord,
} from "../../src/lib/customer-form-helpers.ts";

const CUSTOMER: CustomerRecord = {
  id: "01950000-0000-7000-8000-000000000001",
  version: 4,
  email: "ada@example.com",
  firstName: "Ada",
  lastName: "Lovelace",
  phone: "+14155550123",
  locale: "en-CA",
  tags: ["vip"],
  note: "Prefers email",
  taxExempt: false,
  taxExemptions: [],
  state: "DISABLED",
  accountInvitedAt: null,
  verifiedEmail: false,
  acceptsMarketing: false,
  emailMarketingConsent: { marketingState: "NOT_SUBSCRIBED", consentUpdatedAt: null, source: null },
  smsMarketingConsent: { marketingState: "NOT_SUBSCRIBED", marketingOptInLevel: "UNKNOWN", consentUpdatedAt: null, source: null },
  addresses: [],
  createdAt: "2026-12-01T10:00:00.000Z",
};

describe("tags", () => {
  it("splits on commas and new lines and drops blanks", () => {
    expect(parseTagInput(" vip, wholesale ,,\nnew ")).toEqual(["vip", "wholesale", "new"]);
  });

  it("skips repeats in any capitalisation", () => {
    expect(addTags(["VIP"], "vip, Gold").tags).toEqual(["VIP", "Gold"]);
  });

  it("refuses a tag over 40 characters and says so", () => {
    const r = addTags([], `${"x".repeat(41)}, ok`);
    expect(r.tags).toEqual(["ok"]);
    expect(r.error).toMatch(/at most 40/);
  });

  it("stops at 250 tags", () => {
    const many = Array.from({ length: 250 }, (_, i) => `t${i}`);
    const r = addTags(many, "one more");
    expect(r.tags).toHaveLength(250);
    expect(r.error).toMatch(/at most 250/);
  });
});

describe("phone", () => {
  it("normalises spaces and dashes as the engine does", () => {
    expect(normalizePhone("+1 (415) 555-0123")).toBe("+14155550123");
    expect(normalizePhone("415 555 0123")).toBeNull();
  });

  it("gives a plain hint for a number that is not international", () => {
    expect(phoneProblem("415 555 0123")).toBe("Use international format, for example +14155550123.");
    expect(phoneProblem("+14155550123")).toBeNull();
    expect(phoneProblem("   ")).toBeNull();
  });
});

describe("languages", () => {
  it("adds the customer's own language when it is not in the short list", () => {
    expect(localeOptions("sv-SE").at(-1)).toEqual({ value: "sv-SE", label: "sv-SE" });
    expect(localeOptions("fr-CA").filter((o) => o.value === "fr-CA")).toHaveLength(1);
    expect(localeOptions(null)[0]).toEqual({ value: "", label: "Default language" });
  });
});

describe("address", () => {
  const ok = { ...emptyAddress(), countryCode: "FR", address1: "1 Rue de Rivoli", city: "Paris", zip: "75001" };

  it("ignores an address block until something is typed", () => {
    expect(addressTouched({ ...emptyAddress(), countryCode: "CA" })).toBe(false);
    expect(addressTouched({ ...emptyAddress(), city: "Paris" })).toBe(true);
  });

  it("needs an address line and a country, and a province for US, CA and AU", () => {
    expect(validateAddress(emptyAddress())).toEqual({ countryCode: "Select a country or region.", address1: "Enter an address." });
    expect(validateAddress(ok)).toEqual({});
    expect(validateAddress({ ...ok, countryCode: "US" })).toEqual({ provinceCode: "Select a province or state." });
    expect(validateAddress({ ...ok, countryCode: "DE" }, [{ code: "DE", name: "Germany", provinces: [] }])).toEqual({});
    expect(validateAddress({ ...ok, countryCode: "IN" }, [{ code: "IN", name: "India", provinces: ["MH"] }])).toEqual({ provinceCode: "Select a province or state." });
  });

  it("sends phone and provinceCode (the engine rejects phoneNumber) with blanks as null", () => {
    const body = addressBody({ ...ok, countryCode: "ca", provinceCode: " ON ", phone: "" });
    expect(body).toMatchObject({ countryCode: "CA", provinceCode: "ON", phone: null, address2: null, address1: "1 Rue de Rivoli" });
    expect(Object.keys(body)).not.toContain("phoneNumber");
    expect(Object.keys(body)).not.toContain("zoneCode");
  });

  it("can list countries without the engine", () => {
    const list = fallbackCountries();
    expect(list.find((c) => c.code === "CA")).toEqual({ code: "CA", name: "Canada", provinces: [] });
    expect(list.some((c) => c.code === "EU" || c.code === "ZZ")).toBe(false);
    expect(list.length).toBeGreaterThan(200);
  });

  it("writes the lines of an address block", () => {
    expect(formatAddressLines({ address1: "1 Main St", address2: null, city: "Ottawa", provinceCode: "ON", zip: "K1A 0B1", countryCode: "CA" })).toEqual([
      "1 Main St",
      "Ottawa, ON K1A 0B1",
      "Canada",
    ]);
    expect(formatAddressLines({ address1: "1 Main St", address2: "Unit 2", city: null, provinceCode: null, zip: null, countryCode: "XX" })[1]).toBe("Unit 2");
  });
});

describe("customer form body", () => {
  it("builds a create body with only what was filled and marks the source", () => {
    const form = { ...emptyCustomerForm(), email: "  Ada@Example.com ", firstName: "Ada", emailMarketing: true, collectTax: false };
    expect(buildCreateBody(form)).toEqual({
      email: "ada@example.com",
      firstName: "Ada",
      source: "admin",
      taxExempt: true,
      emailMarketingConsent: { marketingState: "SUBSCRIBED" },
    });
  });

  it("sends the address as the first of `addresses` only when it has an address line", () => {
    const withLine = { ...emptyCustomerForm(), email: "a@b.co", address: { ...emptyAddress(), countryCode: "FR", address1: "1 Rue" } };
    expect(buildCreateBody(withLine).addresses).toEqual([expect.objectContaining({ address1: "1 Rue", countryCode: "FR" })]);
    const noLine = { ...emptyCustomerForm(), email: "a@b.co", address: { ...emptyAddress(), countryCode: "FR", city: "Paris" } };
    expect(buildCreateBody(noLine).addresses).toBeUndefined();
  });

  it("builds an update body from the changes alone, with the version", () => {
    const initial = formFromCustomer(CUSTOMER);
    expect(buildUpdateBody(initial, initial, 4)).toBeNull();
    const body = buildUpdateBody({ ...initial, lastName: "King", note: "", tags: ["vip", "new"], collectTax: false }, initial, 4);
    expect(body).toEqual({ lastName: "King", note: null, tags: ["vip", "new"], taxExempt: true, source: "admin", expectedVersion: 4 });
  });

  it("records consent only when a box changed", () => {
    const initial = formFromCustomer(CUSTOMER);
    const on = buildUpdateBody({ ...initial, emailMarketing: true, smsMarketing: true, smsOptInLevel: "CONFIRMED_OPT_IN" }, initial, 4);
    expect(on?.emailMarketingConsent).toEqual({ marketingState: "SUBSCRIBED" });
    expect(on?.smsMarketingConsent).toEqual({ marketingState: "SUBSCRIBED", marketingOptInLevel: "CONFIRMED_OPT_IN" });
    expect(buildUpdateBody({ ...initial, smsOptInLevel: "CONFIRMED_OPT_IN" }, initial, 4)).toBeNull();
    const subscribed = formFromCustomer({ ...CUSTOMER, emailMarketingConsent: { marketingState: "SUBSCRIBED" } });
    expect(buildUpdateBody({ ...subscribed, emailMarketing: false }, subscribed, 4)?.emailMarketingConsent).toEqual({ marketingState: "UNSUBSCRIBED" });
  });

  it("treats a phone change as the end of SMS consent", () => {
    const subscribed = formFromCustomer({ ...CUSTOMER, smsMarketingConsent: { marketingState: "SUBSCRIBED", marketingOptInLevel: "SINGLE_OPT_IN" } });
    // The form unticks the box when the number changes: the engine already ended consent, so nothing is sent for SMS.
    const unticked = buildUpdateBody({ ...subscribed, phone: "+14155550199", smsMarketing: false }, subscribed, 4);
    expect(unticked).toMatchObject({ phone: "+14155550199" });
    expect(unticked).not.toHaveProperty("smsMarketingConsent");
    // Ticking it again records consent for the new number.
    expect(buildUpdateBody({ ...subscribed, phone: "+14155550199" }, subscribed, 4)?.smsMarketingConsent).toEqual({ marketingState: "SUBSCRIBED", marketingOptInLevel: "SINGLE_OPT_IN" });
    // The same number written another way is not a change.
    expect(samePhone("+1 (415) 555-0123", "+14155550123")).toBe(true);
    expect(samePhone("", "  ")).toBe(true);
    expect(buildUpdateBody({ ...subscribed, phone: "+1 415 555 0123", note: "x" }, subscribed, 4)).not.toHaveProperty("smsMarketingConsent");
  });

  it("never sends addresses when editing", () => {
    const initial = formFromCustomer(CUSTOMER);
    const body = buildUpdateBody({ ...initial, firstName: "A", address: { ...emptyAddress(), address1: "1 Rue", countryCode: "FR" } }, initial, 4);
    expect(body).not.toHaveProperty("addresses");
  });

  it("clears blank profile fields with null", () => {
    const initial = formFromCustomer(CUSTOMER);
    expect(buildUpdateBody({ ...initial, phone: "", firstName: "", locale: "" }, initial, 1)).toMatchObject({ phone: null, firstName: null, locale: null });
  });

  it("tracks whether the form changed", () => {
    const initial = formFromCustomer(CUSTOMER);
    expect(isFormDirty(initial, initial)).toBe(false);
    expect(isFormDirty({ ...initial, tags: [] }, initial)).toBe(true);
    expect(isFormDirty({ ...initial, smsOptInLevel: "CONFIRMED_OPT_IN" }, initial)).toBe(false);
    expect(isFormDirty({ ...initial, address: { ...emptyAddress(), city: "Paris" } }, initial)).toBe(true);
  });

  it("checks email, phone and the SMS box before sending", () => {
    expect(validateCustomerForm(emptyCustomerForm()).email).toBeDefined();
    const form = { ...emptyCustomerForm(), email: "a@b.co", phone: "123", smsMarketing: true };
    const errors = validateCustomerForm(form);
    expect(errors.phone).toBeDefined();
    expect(errors.smsMarketing).toBeDefined();
    const addressErrors = validateCustomerForm({ ...emptyCustomerForm(), email: "a@b.co", address: { ...emptyAddress(), city: "Paris" } });
    expect(Object.keys(addressErrors).sort()).toEqual(["address.address1", "address.countryCode"]);
    expect(validateCustomerForm({ ...emptyCustomerForm(), email: "a@b.co", address: { ...emptyAddress(), city: "Paris" } }, undefined, false)).toEqual({});
  });
});

describe("error mapping", () => {
  const known = ["email", "phone", "firstName", "tags", "smsMarketing", "address.provinceCode", "address.address1"];

  it("puts each userError beside its field, whatever shape the path has", () => {
    const m = mapUserErrors(
      [
        { field: ["email"], message: "Email has already been taken" },
        { field: "tags", message: "Tags is invalid" },
        { field: null, message: "Something else" },
        { field: ["input", "smsMarketingConsent", "marketingState"], message: "Bad state" },
        { field: ["input", "customerId"], message: "The customer needs a phone number" },
      ],
      known,
    );
    expect(m.fields).toEqual({
      email: "Email has already been taken",
      tags: "Tags is invalid",
      smsMarketing: "Bad state",
      phone: "The customer needs a phone number",
    });
    expect(m.general).toEqual(["Something else"]);
  });

  it("renames the engine's address names to the form's", () => {
    const m = mapUserErrors(
      [
        { field: ["address", "zoneCode"], message: "Province can't be blank" },
        { field: ["address", "phoneNumber"], message: "Phone is invalid" },
      ],
      ["provinceCode", "phone"],
    );
    expect(m.fields).toEqual({ provinceCode: "Province can't be blank", phone: "Phone is invalid" });
  });

  it("joins two messages for one field and sends unknown fields to the general list", () => {
    const m = mapUserErrors(
      [
        { field: ["phone"], message: "One." },
        { field: ["phone"], message: "Two." },
        { field: ["wat"], message: "Unknown." },
      ],
      known,
    );
    expect(m.fields.phone).toBe("One. Two.");
    expect(m.general).toEqual(["Unknown."]);
  });

  it("sorts a text-only answer by its leading words", () => {
    const m = mapErrorText("Email is invalid; Phone is invalid; Something odd", known);
    expect(m.fields).toEqual({ email: "Email is invalid", phone: "Phone is invalid" });
    expect(m.general).toEqual(["Something odd"]);
  });

  it("scopes an `addresses:` message to the address block", () => {
    const m = mapErrorText("addresses: Province can't be blank", known, { addressPrefix: "address." });
    expect(m.fields).toEqual({ "address.provinceCode": "Province can't be blank" });
  });

  it("uses userErrors when the answer has them and the text when it does not", () => {
    expect(mapApiErrors({ error: "x", data: { userErrors: [{ field: ["email"], message: "From userErrors" }] } }, known).fields.email).toBe("From userErrors");
    expect(mapApiErrors({ error: "Email has already been taken", data: { error: "Email has already been taken" } }, known).fields.email).toBe("Email has already been taken");
    expect(mapApiErrors({ error: null, data: null }, known).general).toEqual(["Something went wrong. Try again."]);
  });

  it("tells a stale version from other 409s", () => {
    expect(isVersionConflict(409, "Version conflict. The current version is 7")).toBe(true);
    expect(isVersionConflict(409, "Email has already been taken")).toBe(false);
    expect(isVersionConflict(400, "Version conflict. The current version is 7")).toBe(false);
  });
});

describe("consent and account text", () => {
  it("reads email consent, telling a past no from never asked", () => {
    expect(emailConsentStatus({ marketingState: "SUBSCRIBED" }).label).toBe("Subscribed");
    expect(emailConsentStatus({ marketingState: "NOT_SUBSCRIBED", consentUpdatedAt: null }).label).toBe("Not subscribed");
    expect(emailConsentStatus({ marketingState: "NOT_SUBSCRIBED", consentUpdatedAt: "2026-12-01T00:00:00Z" }).label).toBe("Unsubscribed");
  });

  it("reads SMS consent", () => {
    expect(smsConsentStatus(null).label).toBe("Not subscribed");
    expect(smsConsentStatus({ marketingState: "PENDING" }).label).toBe("Waiting for confirmation");
    expect(smsConsentStatus({ marketingState: "SUBSCRIBED" }).tone).toBe("success");
  });

  it("names the account states", () => {
    expect(accountStatus("DISABLED").label).toBe("Account not created");
    expect(accountStatus("INVITED").label).toBe("Invited");
    expect(accountStatus("ENABLED").label).toBe("Account enabled");
  });

  it("writes a tax exemption as words", () => {
    expect(humanizeExemption("US_TX_RESELLER_EXEMPTION")).toBe("US, TX: reseller exemption");
    expect(humanizeExemption("CA_STATUS_CARD_EXEMPTION")).toBe("CA: status card exemption");
  });
});

describe("relativeDate", () => {
  const now = new Date("2026-12-07T20:30:00Z");
  const at = (iso: string) => relativeDate(iso, now, "UTC");

  it("says just now and minutes ago", () => {
    expect(at("2026-12-07T20:29:40Z")).toBe("Just now");
    expect(at("2026-12-07T20:29:00Z")).toBe("1 minute ago");
    expect(at("2026-12-07T20:00:00Z")).toBe("30 minutes ago");
  });

  it("says today at a time, yesterday, then the date", () => {
    expect(at("2026-12-07T14:24:00Z")).toBe("Today at 2:24 pm");
    expect(at("2026-12-06T23:00:00Z")).toBe("Yesterday");
    expect(at("2026-12-03T09:00:00Z")).toBe("Dec 3");
    expect(at("2025-12-03T09:00:00Z")).toBe("Dec 3, 2025");
  });

  it("reads a date a little later than the page's clock as today", () => {
    expect(at("2026-12-07T21:15:00Z")).toBe("Today at 9:15 pm");
    expect(at("2026-12-08T09:00:00Z")).toBe("Dec 8");
  });

  it("counts days in the shop's time zone", () => {
    expect(relativeDate("2026-12-07T03:00:00Z", now, "America/Los_Angeles")).toBe("Yesterday");
  });

  it("returns nothing for a missing or broken date", () => {
    expect(at("")).toBe("");
    expect(relativeDate(null, now)).toBe("");
    expect(at("not a date")).toBe("");
  });
});
