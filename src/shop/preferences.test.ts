// Settings > Checkout and Settings > Customer accounts: the two settings rows, their governed actions and their events.
// What each setting does to a checkout, a paid order or a sign-in is tested where it takes effect (processing.test.ts, checkout-settings.test.ts, sign-in.test.ts).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { checkoutSettingsInput } from "./preferences.ts";
import { ACTIONS } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";

const DEFAULT_FIELDS = {
  contactMethod: "EMAIL", fullNameRequirement: "FIRST_AND_LAST", companyField: "DONT_INCLUDE", addressLine2Field: "OPTIONAL",
  emailMarketingPreselectCountries: [], emailMarketingLabel: "Email me with news and offers",
  smsMarketingMode: "DONT_SHOW", smsMarketingLabel: "Text me with news and offers", tippingEnabled: false,
  orderActions: { buyAgain: false, return: false, cancel: false }, addToCartLimitEnabled: true,
};

const CUSTOM_FIELDS = {
  contactMethod: "PHONE_OR_EMAIL", fullNameRequirement: "LAST_ONLY", companyField: "OPTIONAL", addressLine2Field: "REQUIRED",
  emailMarketingPreselectCountries: ["CA", "US"], emailMarketingLabel: "Send me product updates",
  smsMarketingMode: "CHECKOUT_ONLY", smsMarketingLabel: "Send me texts", tippingEnabled: true,
  orderActions: { buyAgain: true, return: false, cancel: true }, addToCartLimitEnabled: false,
};

test("checkout settings validate country lists, plain labels and order actions, without shadowing related endpoints", () => {
  const { patch } = checkoutSettingsInput({ ...CUSTOM_FIELDS, emailMarketingPreselectCountries: ["US", "CA", "US"] });
  assert.deepEqual(patch, CUSTOM_FIELDS);
  for (const input of [
    { contactMethod: "PHONE" }, { fullNameRequirement: "NONE" }, { companyField: "YES" }, { addressLine2Field: "AUTO" },
    { emailMarketingPreselectCountries: true }, { emailMarketingPreselectCountries: ["ZZ"] }, { emailMarketingPreselectCountries: ["CA", 1] },
    { emailMarketingLabel: "  " }, { smsMarketingLabel: "<b>Subscribe</b>" }, { smsMarketingLabel: "a".repeat(281) },
    { smsMarketingMode: "YES" }, { tippingEnabled: "false" }, { addToCartLimitEnabled: null }, { orderActions: { cancel: true } },
    { orderActions: { ...CUSTOM_FIELDS.orderActions, other: true } }, { orderActions: { ...CUSTOM_FIELDS.orderActions, return: 1 } },
    { customerAccounts: "OPTIONAL" }, { addressAutocomplete: true }, { emailMarketingPreselect: true },
  ]) assert.throws(() => checkoutSettingsInput(input), { status: 400 }, JSON.stringify(input));
});

test("both settings actions are registered, move no money, and need a person (level 1)", () => {
  for (const name of ["cm.checkout.settings_update", "cm.customer_account.settings_update"] as const) {
    assert.equal(ACTIONS[name].movesMoney, false, name);
    assert.equal(DEFAULT_RULES[name].level, 1, name);
    assert.equal(typeof buildExecutors({})[name], "function", name);
  }
});

describe("Settings > Checkout and Customer accounts API", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("set1prefs"); });
  after(async () => { await s.dropAll(); });
  const events = async (area: string) => (await s.t_pool_rows("select payload from base.cm__outbox where org_id = $1 and topic = 'shop/update' and payload ? $2 order by created_at", [s.orgId, area])).map((r) => r.payload);

  test("a shop that never saved reads today's behaviour: no phone, no automatic fulfilment, no archiving, accounts optional", async () => {
    assert.deepEqual((await s.admin("GET", "/checkout-settings")).json, { ...DEFAULT_FIELDS, shippingPhone: "DONT_INCLUDE", autoFulfill: "NONE", autoArchive: false, version: 1 });
    assert.deepEqual((await s.admin("GET", "/customer-account/settings")).json, {
      customerAccounts: "OPTIONAL", version: 1, customerAccountsVersion: "NEW_CUSTOMER_ACCOUNTS", signInMethods: ["EMAIL_CODE"], loginRequiredAtCheckout: false,
    });
  });

  test("a checkout save is one version and one event naming what changed; the same save again changes nothing", async () => {
    const res = await s.admin("PATCH", "/checkout-settings", { shippingPhone: "REQUIRED", autoArchive: true, expectedVersion: 1 });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual([res.json.shippingPhone, res.json.autoFulfill, res.json.autoArchive, res.json.version, res.json.unchanged], ["REQUIRED", "NONE", true, 2, false]);
    const [event] = await events("checkout");
    assert.deepEqual(event.changed, ["checkout.shippingPhone", "checkout.autoArchive"]);
    assert.deepEqual(event.checkout, { ...DEFAULT_FIELDS, shippingPhone: "REQUIRED", autoFulfill: "NONE", autoArchive: true, version: 2 });
    const again = await s.admin("PATCH", "/checkout-settings", { shippingPhone: "REQUIRED", autoArchive: true });
    assert.equal(again.json.unchanged, true);
    assert.equal(again.json.version, 2);
    assert.equal((await events("checkout")).length, 1);
    assert.deepEqual((await s.admin("GET", "/checkout-settings")).json, { ...DEFAULT_FIELDS, shippingPhone: "REQUIRED", autoFulfill: "NONE", autoArchive: true, version: 2 });
  });

  test("a stale version is a 409 that changes nothing", async () => {
    const stale = await s.admin("PATCH", "/checkout-settings", { autoFulfill: "ALL", expectedVersion: 1 });
    assert.equal(stale.status, 409);
    assert.equal((await s.admin("GET", "/checkout-settings")).json.autoFulfill, "NONE");
    const staleAccounts = await s.admin("PATCH", "/customer-account/settings", { customerAccounts: "REQUIRED", expectedVersion: 5 });
    assert.equal(staleAccounts.status, 409);
  });

  test("a key that is only a name on every object is an unknown setting, not a server error", async () => {
    for (const key of ["constructor", "toString", "__proto__"]) {
      const res = await s.admin("PATCH", "/checkout-settings", JSON.parse(`{"${key}": "x"}`));
      assert.equal(res.status, 400, key);
    }
  });

  test("a mistake is refused in userErrors shape, naming the field, and changes nothing", async () => {
    for (const [path, body, field] of [
      ["/checkout-settings", { shippingPhone: "SOMETIMES" }, ["shippingPhone"]], ["/checkout-settings", { autoFulfill: "SOME" }, ["autoFulfill"]],
      ["/checkout-settings", { autoArchive: "yes" }, ["autoArchive"]], ["/checkout-settings", { companyName: "REQUIRED" }, ["companyName"]], ["/checkout-settings", { expectedVersion: 0 }, ["expectedVersion"]],
      ["/customer-account/settings", { customerAccounts: "MAYBE" }, ["customerAccounts"]], ["/customer-account/settings", { signInMethods: [] }, ["signInMethods"]],
    ] as const) {
      const res = await s.admin("PATCH", path, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.deepEqual(res.json.userErrors[0].field, field, JSON.stringify(body));
    }
    assert.equal((await s.admin("PATCH", "/checkout-settings", {})).status, 400);
    assert.equal((await s.admin("GET", "/checkout-settings")).json.version, 2);
  });

  test("stored checkout options round-trip, preserve existing choices and ignore a reordered country list", async () => {
    const saved = await s.admin("PATCH", "/checkout-settings", { ...CUSTOM_FIELDS, expectedVersion: 2 });
    assert.equal(saved.status, 200);
    const expected = { ...CUSTOM_FIELDS, shippingPhone: "REQUIRED", autoArchive: true, autoFulfill: "NONE", version: 3 };
    assert.deepEqual((await s.admin("GET", "/checkout-settings")).json, expected);
    const again = await s.admin("PATCH", "/checkout-settings", {
      ...CUSTOM_FIELDS, emailMarketingPreselectCountries: ["US", "CA"], expectedVersion: 3,
    });
    assert.deepEqual(again.json, { ...expected, unchanged: true });
    assert.equal((await events("checkout")).length, 2);
    const stale = await s.admin("PATCH", "/checkout-settings", { emailMarketingPreselectCountries: [], expectedVersion: 2 });
    assert.equal(stale.status, 409);
    assert.deepEqual((await s.admin("GET", "/checkout-settings")).json, expected);
  });

  test("the customer account setting saves, reads back with the sign-in facts, and queues its own event", async () => {
    const res = await s.admin("PATCH", "/customer-account/settings", { customerAccounts: "REQUIRED" });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.deepEqual([res.json.customerAccounts, res.json.loginRequiredAtCheckout, res.json.version, res.json.unchanged], ["REQUIRED", true, 2, false]);
    const [event] = await events("customerAccounts");
    assert.deepEqual(event.changed, ["customerAccounts.customerAccounts"]);
    assert.equal((await s.admin("PATCH", "/customer-account/settings", { customerAccounts: "REQUIRED" })).json.unchanged, true);
  });

  test("the registered storefronts are listed with their redirect addresses and scopes, and never a secret", async () => {
    assert.deepEqual((await s.admin("GET", "/customer-account/clients")).json, { clients: [] });
    const made = await s.admin("POST", "/customer-account/clients", { redirectUris: ["https://shop.example/account/authorize"], clientSecret: "a-secret-the-caller-chose-0123456789" });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const { clients } = (await s.admin("GET", "/customer-account/clients")).json;
    assert.equal(clients.length, 1);
    assert.deepEqual([clients[0].redirectUris, clients[0].public, clients[0].scopes.includes("openid")], [["https://shop.example/account/authorize"], false, true]);
    assert.doesNotMatch(JSON.stringify(clients), /secret|sha256|a-secret-the-caller/i);
  });

  test("a caller with no key is refused", async () => {
    assert.equal((await s.admin("GET", "/checkout-settings", undefined, null)).status, 401);
    assert.equal((await s.admin("PATCH", "/customer-account/settings", { customerAccounts: "DISABLED" }, null)).status, 401);
  });
});
