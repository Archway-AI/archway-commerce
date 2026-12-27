// Creating and editing a customer in the admin: Shopify's CustomerInput (names, email, phone, locale, note, tags, tax exempt, addresses, marketing
// consent) through the governed actions cm.customer.create and cm.customer.update, with every wrong field answered as a userError.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { depthWorld } from "./depth-support.ts";
import type { DepthWorld } from "./depth-support.ts";
import { E164, canonicalLocale, normalizePhone, profileErrors } from "./profile-input.ts";

describe("profile checks (pure)", () => {
  test("E.164 phones", () => {
    for (const ok of ["+14155550123", "+442071838750", "+81312345678"]) assert.ok(E164.test(ok), ok);
    for (const bad of ["4155550123", "+0123456", "+1 415 555 0123", "+1415", "+1234567890123456", "(415) 555-0123"]) assert.ok(!E164.test(bad), bad);
  });
  test("a phone written with spaces and brackets is stored in E.164 form", () => {
    assert.equal(normalizePhone("+1 (415) 555-0123"), "+14155550123");
    assert.equal(normalizePhone("415-555-0123"), null);
  });
  test("locales are canonicalised or refused", () => {
    assert.equal(canonicalLocale("fr-ca"), "fr-CA");
    assert.equal(canonicalLocale("not a locale"), null);
  });
  test("every wrong field is reported at once, with its path", () => {
    const errors = profileErrors({ email: "nope", phone: "555", locale: "??", note: "x".repeat(5001), tags: ["a".repeat(256)], firstName: "f".repeat(256) });
    assert.deepEqual(errors.map((e) => e.field?.[0]).sort(), ["email", "firstName", "locale", "note", "phone", "tags"]);
    assert.deepEqual(profileErrors({ phone: null, locale: null, note: null, firstName: null }), [], "null clears a field");
  });
});

describe("create and edit a customer", () => {
  let d: DepthWorld;
  before(async () => { d = await depthWorld("cus1"); });
  after(async () => { await d.drop(); });

  test("a full CustomerInput is stored and read back", async () => {
    const r = await d.api("POST", "/customers", {
      email: "Ada@Example.com", firstName: "Ada", lastName: "Lovelace", phone: "+14155550123", locale: "fr-ca", note: "Prefers morning calls", tags: ["vip", "wholesale"], taxExempt: true,
      addresses: [{ address1: "1 Main St", city: "Ottawa", provinceCode: "ON", countryCode: "CA", zip: "K1A 0B1" }],
      emailMarketingConsent: { marketingState: "SUBSCRIBED", source: undefined }, source: "admin",
    });
    assert.equal(r.status, 201, r.text);
    const got = (await d.api("GET", `/customers/${r.body.id}`)).body;
    assert.deepEqual([got.email, got.firstName, got.lastName, got.phone, got.locale, got.note, got.tags, got.taxExempt], ["ada@example.com", "Ada", "Lovelace", "+14155550123", "fr-CA", "Prefers morning calls", ["vip", "wholesale"], true]);
    assert.equal(got.addresses.length, 1);
    assert.equal(got.addresses[0].isDefault, true);
    assert.equal(got.emailMarketingConsent.marketingState, "SUBSCRIBED");
    const consent = await d.rows("select source, state from base.cm__customer_consents where customer_id = $1", [r.body.id]);
    assert.deepEqual(consent, [{ source: "admin", state: "subscribed" }], "the decision is recorded with where it was taken");
    assert.equal((await d.outboxTopics(d.orgA, "customers/create")).some((e) => e.payload.email === "ada@example.com"), true);
  });

  test("wrong fields come back as userErrors, all at once, and nothing is written", async () => {
    const before = (await d.rows("select count(*)::int n from base.cm__customers where org_id = $1", [d.orgA]))[0].n;
    const r = await d.api("POST", "/customers", { email: "not-an-email", phone: "555-1234", locale: "zz-??", tags: "vip" });
    assert.equal(r.status, 400);
    assert.deepEqual(r.body.userErrors.map((e: any) => [e.field, e.code]).sort(), [[["email"], "INVALID"], [["locale"], "INVALID"], [["phone"], "INVALID"], [["tags"], "INVALID"]]);
    assert.ok(r.body.userErrors.every((e: any) => typeof e.message === "string" && e.message));
    assert.equal((await d.rows("select count(*)::int n from base.cm__customers where org_id = $1", [d.orgA]))[0].n, before);
  });

  test("an email already taken is a TAKEN userError on the email field", async () => {
    await d.customer({ email: "taken@example.com" });
    const r = await d.api("POST", "/customers", { email: "TAKEN@example.com" });
    assert.equal(r.status, 409);
    assert.deepEqual(r.body.userErrors, [{ field: ["email"], message: "Email has already been taken", code: "TAKEN" }]);
  });

  test("an edit changes only what differs, bumps the version once, and refuses a stale one", async () => {
    const c = await d.customer({ firstName: "Old" });
    const patch = await d.api("PATCH", `/customers/${c.id}`, { firstName: "New", locale: "de", phone: "+4915112345678", expectedVersion: c.version });
    assert.equal(patch.status, 200, patch.text);
    assert.equal(patch.body.version, c.version + 1);
    const same = await d.api("PATCH", `/customers/${c.id}`, { firstName: "New", expectedVersion: patch.body.version });
    assert.equal(same.body.version, patch.body.version, "the same values change nothing");
    const stale = await d.api("PATCH", `/customers/${c.id}`, { firstName: "Late", expectedVersion: c.version });
    assert.equal(stale.status, 409);
    assert.equal((await d.api("GET", `/customers/${c.id}`)).body.firstName, "New");
    const taken = await d.api("PATCH", `/customers/${c.id}`, { email: "taken@example.com", expectedVersion: patch.body.version });
    assert.equal(taken.status, 409);
    assert.equal(taken.body.userErrors[0].code, "TAKEN");
  });

  test("a staff decision on email consent replaces an earlier one and records its source", async () => {
    const c = await d.customer({ emailMarketingConsent: { marketingState: "SUBSCRIBED" }, source: "admin" });
    const r = await d.api("PATCH", `/customers/${c.id}`, { emailMarketingConsent: { marketingState: "UNSUBSCRIBED" }, source: "admin", expectedVersion: c.version });
    assert.equal(r.status, 200, r.text);
    const got = (await d.api("GET", `/customers/${c.id}`)).body;
    assert.equal(got.emailMarketingConsent.marketingState, "NOT_SUBSCRIBED");
    assert.deepEqual((await d.rows("select state, source from base.cm__customer_consents where customer_id = $1 order by consented_at, id", [c.id])).map((x) => `${x.state}:${x.source}`), ["subscribed:admin", "unsubscribed:admin"]);
  });

  test("an address change ends consent unless the replacement has a fresh decision", async () => {
    const c = await d.customer({ emailMarketingConsent: { marketingState: "SUBSCRIBED" }, source: "admin" });
    const path = `/customers/${c.id}`;
    const next = await d.api("PATCH", path, { email: d.email(), expectedVersion: c.version });
    assert.equal(next.status, 200, next.text);
    assert.equal((await d.api("GET", path)).body.emailMarketingConsent.marketingState, "NOT_SUBSCRIBED");
    const granted = await d.api("PATCH", path, {
      email: d.email(), expectedVersion: next.body.version, source: "admin", emailMarketingConsent: { marketingState: "SUBSCRIBED" },
    });
    assert.equal(granted.status, 200, granted.text);
    assert.equal((await d.api("GET", path)).body.emailMarketingConsent.marketingState, "SUBSCRIBED");
    const imported = await d.api("PATCH", path, {
      email: d.email(), expectedVersion: granted.body.version, source: "import",
      emailMarketingConsent: { marketingState: "SUBSCRIBED", consentUpdatedAt: "2025-01-01T00:00:00Z" },
    });
    assert.equal(imported.status, 200, imported.text);
    assert.equal((await d.api("GET", path)).body.emailMarketingConsent.marketingState, "NOT_SUBSCRIBED");
    const history = await d.rows("select state from base.cm__customer_consents where customer_id = $1 order by consented_at, id", [c.id]);
    assert.deepEqual(history.map(r => r.state), ["subscribed", "unsubscribed", "subscribed", "unsubscribed"]);
  });

  test("another shop's customer is not found, and cannot be edited", async () => {
    const mine = await d.customer({ email: "mine@example.com" });
    const theirs = await d.customer({ email: "mine@example.com" }, d.apiB);
    assert.notEqual(mine.id, theirs.id, "the same email is a different customer in each shop");
    assert.equal((await d.api("GET", `/customers/${theirs.id}`)).status, 404);
    assert.equal((await d.api("PATCH", `/customers/${theirs.id}`, { firstName: "Hijack", expectedVersion: theirs.version })).status, 404);
    assert.equal((await d.apiB("GET", `/customers/${theirs.id}`)).body.firstName ?? null, null);
  });
});
