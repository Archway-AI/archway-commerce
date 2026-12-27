// SMS marketing consent next to email consent: Shopify's states and opt-in levels, a phone in E.164 form, every change recorded with time and source.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { depthWorld } from "./depth-support.ts";
import type { DepthWorld } from "./depth-support.ts";
import { smsConsentInput } from "./sms-consent.ts";

describe("SMS consent input (pure)", () => {
  test("states and levels are Shopify's, the level defaults to UNKNOWN", () => {
    assert.deepEqual(smsConsentInput({ marketingState: "SUBSCRIBED" }), { state: "SUBSCRIBED", optInLevel: "UNKNOWN", consentUpdatedAt: undefined });
    assert.equal(smsConsentInput({ marketingState: "PENDING", marketingOptInLevel: "CONFIRMED_OPT_IN" }).optInLevel, "CONFIRMED_OPT_IN");
    for (const bad of [undefined, {}, { marketingState: "NOT_SUBSCRIBED" }, { marketingState: "SUBSCRIBED", marketingOptInLevel: "DOUBLE" }, { marketingState: "SUBSCRIBED", consentUpdatedAt: "nope" }]) {
      assert.throws(() => smsConsentInput(bad), Error, JSON.stringify(bad));
    }
    assert.throws(() => smsConsentInput({ marketingState: "SUBSCRIBED", consentUpdatedAt: "2999-01-01T00:00:00Z" }), /future/);
  });
});

describe("SMS marketing consent", () => {
  let d: DepthWorld;
  before(async () => { d = await depthWorld("cus3"); });
  after(async () => { await d.drop(); });
  const sms = (id: string, smsMarketingConsent: unknown, extra: Record<string, unknown> = {}) => d.api("PUT", `/customers/${id}/sms-marketing-consent`, { smsMarketingConsent, ...extra });

  test("a subscribed customer is shown with state, level, time and source, and the decision is in the history", async () => {
    const c = await d.customer({ phone: "+14155550123" });
    const r = await sms(c.id, { marketingState: "SUBSCRIBED", marketingOptInLevel: "SINGLE_OPT_IN", consentUpdatedAt: "2026-12-01T10:00:00Z" });
    assert.equal(r.status, 200, r.text);
    const got = (await d.api("GET", `/customers/${c.id}`)).body;
    assert.deepEqual([got.smsMarketingConsent.marketingState, got.smsMarketingConsent.marketingOptInLevel, got.smsMarketingConsent.source, got.smsMarketingConsent.consentUpdatedAt], ["SUBSCRIBED", "SINGLE_OPT_IN", "admin", "2026-12-01T10:00:00.000Z"]);
    assert.equal(got.emailMarketingConsent.marketingState, "NOT_SUBSCRIBED", "email consent is a separate decision");
    assert.deepEqual(await d.rows("select channel, state, source, opt_in_level from base.cm__customer_consents where customer_id = $1", [c.id]), [{ channel: "sms", state: "subscribed", source: "admin", opt_in_level: "SINGLE_OPT_IN" }]);
    const events = (await d.outboxTopics(d.orgA, "customers/sms_marketing_consent_update")).filter((e) => e.payload.marketing_consent?.channel === "sms");
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.sms_marketing_consent.state, "SUBSCRIBED");
  });

  test("asking for the state the customer is already in writes nothing; a change of mind is a new row", async () => {
    const c = await d.customer({ phone: "+14155550124" });
    await sms(c.id, { marketingState: "SUBSCRIBED", marketingOptInLevel: "CONFIRMED_OPT_IN" });
    const v1 = (await d.api("GET", `/customers/${c.id}`)).body.version;
    await sms(c.id, { marketingState: "SUBSCRIBED", marketingOptInLevel: "CONFIRMED_OPT_IN" });
    assert.equal((await d.api("GET", `/customers/${c.id}`)).body.version, v1);
    await sms(c.id, { marketingState: "UNSUBSCRIBED", marketingOptInLevel: "CONFIRMED_OPT_IN" });
    assert.deepEqual((await d.rows("select state from base.cm__customer_consents where customer_id = $1 order by consented_at, id", [c.id])).map((x) => x.state), ["subscribed", "unsubscribed"]);
    assert.equal((await d.api("GET", `/customers/${c.id}`)).body.smsMarketingConsent.marketingState, "UNSUBSCRIBED");
  });

  test("no phone, a phone that is not E.164, a future time and an older time are refused as userErrors", async () => {
    const noPhone = await d.customer();
    let r = await sms(noPhone.id, { marketingState: "SUBSCRIBED" });
    assert.equal(r.status, 400);
    assert.equal(r.body.userErrors[0].code, "INVALID");
    const legacyPhone = await d.customer();
    await d.rows("update base.cm__customers set phone = '555 0100' where id = $1", [legacyPhone.id]);
    r = await sms(legacyPhone.id, { marketingState: "SUBSCRIBED" });
    assert.match(r.body.userErrors[0].message, /E\.164/);
    const c = await d.customer({ phone: "+14155550125" });
    r = await sms(c.id, { marketingState: "SUBSCRIBED", consentUpdatedAt: "2999-01-01T00:00:00Z" });
    assert.deepEqual(r.body.userErrors[0].field, ["input", "smsMarketingConsent", "consentUpdatedAt"]);
    await sms(c.id, { marketingState: "SUBSCRIBED", consentUpdatedAt: "2026-12-01T00:00:00Z" });
    r = await sms(c.id, { marketingState: "UNSUBSCRIBED", consentUpdatedAt: "2026-11-01T00:00:00Z" });
    assert.equal(r.status, 400, "a decision older than the one on record is refused");
    assert.equal((await d.rows("select count(*)::int n from base.cm__customer_consents where customer_id = $1", [c.id]))[0].n, 1);
  });

  test("create takes smsMarketingConsent in the same input as the phone", async () => {
    const made = await d.api("POST", "/customers", { email: d.email(), phone: "+14155550126", smsMarketingConsent: { marketingState: "SUBSCRIBED", marketingOptInLevel: "SINGLE_OPT_IN" }, source: "admin" });
    assert.equal(made.status, 201, made.text);
    assert.equal((await d.api("GET", `/customers/${made.body.id}`)).body.smsMarketingConsent.marketingState, "SUBSCRIBED");
    const noPhone = await d.api("POST", "/customers", { email: d.email(), smsMarketingConsent: { marketingState: "SUBSCRIBED" } });
    assert.equal(noPhone.status, 400);
    assert.equal((await d.rows("select count(*)::int n from base.cm__customers where email = $1", [noPhone.body.email ?? "none"]))[0].n, 0);
  });

  test("another shop's customer cannot be touched", async () => {
    const theirs = await d.customer({ phone: "+14155550127" }, d.apiB);
    assert.equal((await sms(theirs.id, { marketingState: "SUBSCRIBED" })).status, 404);
    assert.equal((await d.apiB("GET", `/customers/${theirs.id}`)).body.smsMarketingConsent.marketingState, "NOT_SUBSCRIBED");
  });

  test("a new phone and an explicit SMS consent in one request are both applied", async () => {
    const c = await d.customer({ phone: "+14155550211" });
    await sms(c.id, { marketingState: "SUBSCRIBED", consentUpdatedAt: "2025-12-01T00:00:00Z" });
    const v = (await d.api("GET", `/customers/${c.id}`)).body.version;
    const r = await d.api("PATCH", `/customers/${c.id}`, { phone: "+14155550212", expectedVersion: v, smsMarketingConsent: { marketingState: "SUBSCRIBED", consentUpdatedAt: "2026-01-01T00:00:00Z" } });
    assert.equal(r.status, 200, r.text);
    assert.equal((await d.api("GET", `/customers/${c.id}`)).body.smsMarketingConsent.marketingState, "SUBSCRIBED");
  });

  test("changing or removing the phone ends a standing SMS consent", async () => {
    const c = await d.customer({ phone: "+14155550191" });
    await sms(c.id, { marketingState: "SUBSCRIBED" });
    const moved = await d.api("PATCH", `/customers/${c.id}`, { phone: "+14155550192", expectedVersion: (await d.api("GET", `/customers/${c.id}`)).body.version });
    assert.equal(moved.status, 200, moved.text);
    const got = (await d.api("GET", `/customers/${c.id}`)).body;
    assert.equal(got.smsMarketingConsent.marketingState, "UNSUBSCRIBED");
    assert.deepEqual((await d.rows("select state from base.cm__customer_consents where customer_id = $1 and channel = 'sms' order by consented_at, id", [c.id])).map((x) => x.state), ["subscribed", "unsubscribed"]);
    const cleared = await d.api("PATCH", `/customers/${c.id}`, { phone: null, expectedVersion: got.version });
    assert.equal(cleared.status, 200, cleared.text);
  });
});
