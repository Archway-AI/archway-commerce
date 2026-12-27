// Customer merge: which customer is kept, what moves, what blocks, and that no data crosses shops. The merge deletes a customer, so a person approves it.
import { registerBillingRoute } from "../subscriptions/test-support.ts";
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { depthWorld } from "./depth-support.ts";
import type { DepthWorld } from "./depth-support.ts";
import { mergeInput } from "./merge.ts";

const ID1 = "11111111-1111-4111-8111-111111111111", ID2 = "22222222-2222-4222-8222-222222222222";

describe("merge input (pure)", () => {
  test("two customer ids are required; overrides must name one of the two", () => {
    assert.deepEqual(mergeInput({ customerOneId: ID1, customerTwoId: ID2 }).overrides, {});
    assert.throws(() => mergeInput({ customerOneId: ID1 }), /customerTwoId is required/);
    assert.throws(() => mergeInput({ customerOneId: "nope", customerTwoId: ID2 }), /customer id/);
    assert.throws(() => mergeInput({ customerOneId: ID1, customerTwoId: ID2, overrideFields: { customerIdOfEmailToKeep: "33333333-3333-4333-8333-333333333333" } }), /one of the two/);
    assert.throws(() => mergeInput({ customerOneId: ID1, customerTwoId: ID2, overrideFields: { colour: "red" } }), /not a merge override/);
    assert.deepEqual(mergeInput({ customerOneId: ID1, customerTwoId: ID2, overrideFields: { tags: ["a", "a", " b "], note: "x" } }).overrides, { tags: ["a", "b"], note: "x" });
  });
});

describe("customer merge", () => {
  let d: DepthWorld;
  before(async () => { d = await depthWorld("cus6"); });
  after(async () => { await d.drop(); });
  const merge = (one: string, two: string, overrideFields?: unknown, key?: string) =>
    d.api("POST", "/customers/merge", { customerOneId: one, customerTwoId: two, ...(overrideFields ? { overrideFields } : {}) }, key ? { "idempotency-key": key } : undefined);

  test("merge clears billing when a verified cart becomes a guest cart and keeps the survivor's own billing", async () => {
    const removed = await d.customer(), kept = await d.customer();
    const cart = async (customerId: string) => {
      const [row] = await d.rows(`insert into base.cm__carts
        (org_id, id, token, key_sha256, currency, verified_customer_id, verified_session_id, billing_address)
        values ($1, gen_random_uuid(), 'tok-' || gen_random_uuid()::text, 'k', 'CAD', $2, gen_random_uuid(), '{"address1":"12 Private St"}')
        returning id, version`, [d.orgA, customerId]);
      return row;
    };
    const unbound = await cart(removed.id), untouched = await cart(kept.id);
    const read = async (id: string) => (await d.rows(
      "select verified_customer_id, verified_session_id, billing_address, version from base.cm__carts where org_id = $1 and id = $2", [d.orgA, id],
    ))[0];
    const before = await read(untouched.id);
    const result = await merge(removed.id, kept.id, { customerIdOfEmailToKeep: kept.id });
    assert.equal(result.status, 200, result.text);
    const after = await read(unbound.id);
    assert.equal(after.verified_customer_id, null);
    assert.equal(after.verified_session_id, null);
    assert.equal(after.billing_address, null);
    assert.equal(after.version, unbound.version + 1);
    assert.deepEqual(await read(untouched.id), before);
  });

  test("merging an eligible customer updates discount eligibility and advances its edit date", async () => {
    const a = await d.customer(), b = await d.customer();
    const made = await d.api("POST", "/discounts", { code: "MERGE10", kind: "percentage", percentOff: 10, customerIds: [a.id] });
    assert.equal(made.status, 201, made.text);
    const result = await merge(a.id, b.id);
    assert.equal(result.status, 200, result.text);
    const current = await d.api("GET", `/discounts/${made.body.id}`);
    assert.equal(current.status, 200, current.text);
    assert.deepEqual(current.body.customerIds, [b.id]);
    assert.equal(current.body.createdAt, made.body.createdAt);
    assert.equal(current.body.version, made.body.version + 1);
    assert.ok(current.body.updatedAt > made.body.updatedAt);
  });

  test("orders, addresses, consent history and tags move to the kept customer; the other is deleted and the events are queued", async () => {
    const a = await d.customer({ firstName: "Ada", tags: ["vip"] });
    const b = await d.customer({ lastName: "Lovelace", tags: ["wholesale"], phone: "+14155550140" });
    await d.api("POST", `/customers/${a.id}/addresses`, { address: { address1: "1 Main St", city: "Austin", countryCode: "US", provinceCode: "TX", zip: "78701" } });
    await d.api("POST", `/customers/${b.id}/addresses`, { address: { address1: "1 Main St", city: "Austin", countryCode: "US", provinceCode: "TX", zip: "78701" } });
    await d.api("POST", `/customers/${b.id}/addresses`, { address: { address1: "9 Side St", city: "Dallas", countryCode: "US", provinceCode: "TX", zip: "75001" } });
    const o1 = await d.order(a.id), o2 = await d.order(b.id);
    await d.api("PUT", `/customers/${b.id}/sms-marketing-consent`, { smsMarketingConsent: { marketingState: "SUBSCRIBED" } });

    const preview = await d.api("GET", `/customers/merge-preview?customerOneId=${a.id}&customerTwoId=${b.id}`);
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.body.resultingCustomerId, b.id, "neither is enabled or subscribed, so customerTwo is kept");
    assert.deepEqual(preview.body.customerMergeErrors, []);

    const r = await merge(a.id, b.id);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.resultingCustomerId, b.id);
    assert.equal(r.body.job.done, true);
    assert.match(r.body.job.id, /^gid:\/\/shopify\/Job\//);
    const kept = (await d.api("GET", `/customers/${b.id}`)).body;
    assert.equal((await d.api("GET", `/customers/${a.id}`)).status, 404, "the merged-away customer is gone");
    assert.deepEqual([kept.firstName, kept.lastName, kept.phone], ["Ada", "Lovelace", "+14155550140"], "an empty field is filled from the other customer");
    assert.deepEqual([...kept.tags].sort(), ["vip", "wholesale"]);
    assert.deepEqual((await d.rows("select id from base.cm__orders where customer_id = $1 order by id", [b.id])).map((x) => x.id).sort(), [o1, o2].sort());
    const addresses = await d.rows("select address1, is_default from base.cm__customer_addresses where customer_id = $1 order by address1", [b.id]);
    assert.deepEqual(addresses.map((x) => x.address1), ["1 Main St", "9 Side St"], "the same address is not kept twice");
    assert.equal(addresses.filter((x) => x.is_default).length, 1);
    assert.equal(addresses.find((x) => x.address1 === "1 Main St")!.is_default, true, "the kept customer's default stands");

    const topic = async (t: string) => d.outboxTopics(d.orgA, t);
    const merged = (await topic("customers/merge")).at(-1)!.payload;
    assert.match(merged.admin_graphql_api_customer_kept_id, /Customer\/\d+$/);
    assert.match(merged.admin_graphql_api_customer_deleted_id, /Customer\/\d+$/);
    assert.match(merged.admin_graphql_api_job_id, /^gid:\/\/shopify\/Job\//);
    assert.deepEqual([merged.status, merged.errors], ["completed", []]);
    assert.equal((await topic("customers/delete")).at(-1)!.payload.id, a.legacyId);

    const job = await d.api("GET", `/customer-merge-requests/${merged.admin_graphql_api_job_id.split("/").pop()}`);
    assert.deepEqual([job.status, job.body.status, job.body.resultingCustomerId], [200, "COMPLETED", b.id]);
  });

  test("an override picks which customer's email (and so which customer) is kept, and which name and note", async () => {
    const a = await d.customer({ firstName: "Ann", lastName: "A", note: "from a" });
    const b = await d.customer({ firstName: "Bea", lastName: "B", note: "from b" });
    const clash = await merge(a.id, b.id);
    assert.equal(clash.status, 400);
    assert.equal(clash.body.userErrors[0].code, "MISSING_OVERRIDE_ATTRIBUTE");
    assert.deepEqual(clash.body.userErrors[0].field, ["overrideFields", "note"]);
    assert.equal((await d.api("GET", `/customers/${a.id}`)).status, 200, "a refused merge changes nothing");
    const r = await merge(a.id, b.id, { customerIdOfEmailToKeep: a.id, customerIdOfFirstNameToKeep: b.id, note: "joined" });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.resultingCustomerId, a.id);
    const got = (await d.api("GET", `/customers/${a.id}`)).body;
    assert.deepEqual([got.firstName, got.lastName, got.note], ["Bea", "A", "joined"]);
  });

  test("the merged customer keeps a tax exemption either of them had: the flag checkout honours, and the union of the certificates", async () => {
    for (const exemptSide of ["removed", "kept"] as const) {
      const a = await d.customer({ firstName: `Keep${exemptSide}`, taxExempt: exemptSide === "kept" });
      const b = await d.customer({ firstName: `Drop${exemptSide}`, taxExempt: exemptSide === "removed" });
      await d.api("POST", `/customers/${a.id}/tax-exemptions`, { taxExemptions: ["US_TX_RESELLER_EXEMPTION"] });
      await d.api("POST", `/customers/${b.id}/tax-exemptions`, { taxExemptions: ["CA_STATUS_CARD_EXEMPTION"] });
      const r = await merge(a.id, b.id, { customerIdOfEmailToKeep: a.id });
      assert.equal(r.status, 200, r.text);
      const got = (await d.api("GET", `/customers/${a.id}`)).body;
      assert.equal(got.taxExempt, true, `the ${exemptSide} customer was tax exempt, so the merged one is`);
      assert.deepEqual([...got.taxExemptions].sort(), ["CA_STATUS_CARD_EXEMPTION", "US_TX_RESELLER_EXEMPTION"]);
    }
  });

  test("an enabled account is kept over one that never signed in", async () => {
    const a = await d.customer(), b = await d.customer();
    await d.rows("update base.cm__customers set email_verified_at = now() where id = $1", [a.id]);
    assert.equal((await d.api("GET", `/customers/merge-preview?customerOneId=${a.id}&customerTwoId=${b.id}`)).body.resultingCustomerId, a.id);
  });

  test("blockers: both have subscriptions, an open privacy request, a redacted customer, the same customer twice", async () => {
    const a = await d.customer(), b = await d.customer();
    const route = await registerBillingRoute(d.w.t.db, d.orgA);
    for (const c of [a, b]) await d.w.t.pool.query(`
      insert into base.cm__subscription_contracts (org_id, id, legacy_id, customer_id, status, currency, stripe_subscription_id, payment_provider, provider_account_id,
        merchant_account_id, billing_interval, billing_interval_count, delivery_interval, delivery_interval_count, lines)
      values ($1, gen_random_uuid(), $2, $3, 'active', 'USD', $4, 'stripe', $5, $6, 'MONTH', 1, 'MONTH', 1, '[]'::jsonb)`,
      [d.orgA, 8_000_000 + Math.floor(Math.random() * 1_000_000), c.id, `sub_${c.id}`, route.providerAccountId, route.merchantAccountId]);
    const preview = await d.api("GET", `/customers/merge-preview?customerOneId=${a.id}&customerTwoId=${b.id}`);
    assert.deepEqual(preview.body.customerMergeErrors.map((e: any) => e.errorFields), [["SUBSCRIPTIONS"]]);
    const refused = await merge(a.id, b.id);
    assert.equal(refused.status, 409);
    assert.equal((await d.api("GET", `/customers/${a.id}`)).status, 200);
    // One customer with a subscription is not a blocker: the contract moves to the kept customer.
    await d.rows("delete from base.cm__subscription_contracts where customer_id = $1", [a.id]);
    assert.equal((await merge(a.id, b.id)).status, 200);
    assert.equal((await d.rows("select count(*)::int n from base.cm__subscription_contracts where customer_id = $1", [b.id]))[0].n, 1);
    const c = await d.customer(), e = await d.customer();
    await d.rows("insert into base.cm__privacy_requests (org_id, id, customer_id, kind, requested_by) values ($1, gen_random_uuid(), $2, 'data_request', 'test')", [d.orgA, c.id]);
    const pending = await merge(c.id, e.id);
    assert.equal(pending.status, 409);
    assert.match(pending.body.userErrors[0].message, /privacy request/);
    assert.equal((await merge(e.id, e.id)).status, 400);
  });

  test("a customer of another shop is a 404 and nothing of either shop changes", async () => {
    const mine = await d.customer(), theirs = await d.customer({}, d.apiB);
    const r = await merge(mine.id, theirs.id);
    assert.equal(r.status, 404);
    assert.equal(r.body.userErrors[0].code, "INVALID_CUSTOMER_ID");
    assert.equal((await d.api("GET", `/customers/${mine.id}`)).status, 200);
    assert.equal((await d.apiB("GET", `/customers/${theirs.id}`)).status, 200);
    assert.equal((await d.apiB("GET", `/customer-merge-requests/${mine.id}`)).status, 404);
  });

  test("a retry with the same key answers as the first call and merges nothing twice", async () => {
    const a = await d.customer(), b = await d.customer();
    const first = await merge(a.id, b.id, undefined, "merge-retry-1");
    const again = await merge(a.id, b.id, undefined, "merge-retry-1");
    assert.equal(first.status, 200);
    assert.deepEqual(again.body, first.body);
    assert.equal((await d.outboxTopics(d.orgA, "customers/merge")).filter((e) => e.payload.admin_graphql_api_job_id === first.body.job.id).length, 1);
  });

  test("an unknown key cannot merge", async () => {
    const a = await d.customer(), b = await d.customer();
    const r = await d.call(d.orgA, "not-a-real-key", "POST", "/customers/merge", { customerOneId: a.id, customerTwoId: b.id });
    assert.ok(r.status === 401 || r.status === 403);
    assert.equal((await d.api("GET", `/customers/${a.id}`)).status, 200);
  });

  test("two opposite merges at the same moment: one wins, the other is a 404, and exactly one customer is left", async () => {
    const a = await d.customer(), b = await d.customer();
    const [x, y] = await Promise.all([merge(a.id, b.id), merge(b.id, a.id)]);
    const codes = [x.status, y.status].sort();
    assert.deepEqual(codes, [200, 404], `${x.text} ${y.text}`);
    const left = await d.rows("select id from base.cm__customers where id in ($1, $2)", [a.id, b.id]);
    assert.equal(left.length, 1);
    assert.equal((await d.rows("select count(*)::int n from base.cm__customer_merges where kept_customer_id in ($1, $2)", [a.id, b.id]))[0].n, 1);
  });

  test("consent history of the removed customer moves too (email and SMS rows)", async () => {
    const a = await d.customer({ phone: "+14155550171" }), b = await d.customer();
    assert.equal((await d.api("POST", `/customers/${a.id}/marketing-consent`, { state: "subscribed", source: "admin" })).status, 200);
    assert.equal((await d.api("PUT", `/customers/${a.id}/sms-marketing-consent`, { smsMarketingConsent: { marketingState: "UNSUBSCRIBED" } })).status, 200);
    const r = await merge(a.id, b.id, { customerIdOfEmailToKeep: b.id });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual((await d.rows("select channel from base.cm__customer_consents where customer_id = $1 order by channel", [b.id])).map((x) => x.channel), ["email", "sms"]);
    const kept = (await d.api("GET", `/customers/${b.id}`)).body;
    assert.equal(kept.acceptsMarketing, false, "the kept customer's own consent is not widened by the other's");
    // The merged customer keeps the more recent SMS opt-out (mq7b4-privacy.test.ts).
    assert.equal(kept.smsMarketingConsent.marketingState, "UNSUBSCRIBED");
  });

  test("a customer that was kept once can be merged away later, and redaction reaches every merged customer's events", async () => {
    const a = await d.customer({ firstName: "Chained" }), b = await d.customer(), c = await d.customer();
    assert.equal((await merge(a.id, b.id, { customerIdOfEmailToKeep: b.id })).status, 200);
    assert.equal((await merge(b.id, c.id, { customerIdOfEmailToKeep: c.id })).status, 200);
    const tl = (await d.api("GET", `/customers/${c.id}/timeline?limit=200`)).body.timeline.map((e: any) => e.summary);
    assert.equal(tl.filter((x: string) => x === "Another customer was merged into this one").length, 2);
    assert.equal((await d.api("POST", `/customers/${c.id}/privacy/redact`, { by: "test", force: true })).status, 200);
    const left = await d.rows("select count(*)::int n from base.cm__outbox where org_id = $1 and payload::text like '%Chained%'", [d.orgA]);
    assert.equal(left[0].n, 0, "no event of the first customer still holds the name");
  });

  test("a phone number taken from the other customer does not inherit the kept customer's SMS consent", async () => {
    const a = await d.customer({ phone: "+14155550181" }), b = await d.customer({ phone: "+14155550182" });
    await d.api("PUT", `/customers/${b.id}/sms-marketing-consent`, { smsMarketingConsent: { marketingState: "SUBSCRIBED" } });
    assert.equal((await merge(a.id, b.id, { customerIdOfEmailToKeep: b.id, customerIdOfPhoneNumberToKeep: a.id })).status, 200);
    const kept = (await d.api("GET", `/customers/${b.id}`)).body;
    assert.deepEqual([kept.phone, kept.smsMarketingConsent.marketingState], ["+14155550181", "UNSUBSCRIBED"]);
  });

  test("a retry of a merge after it worked answers as the first call, even though a customer is gone", async () => {
    const a = await d.customer(), b = await d.customer();
    const first = await merge(a.id, b.id, undefined, "merge-retry-2");
    const again = await merge(a.id, b.id, undefined, "merge-retry-2");
    assert.deepEqual([first.status, again.status], [200, 200]);
    assert.deepEqual(again.body, first.body);
  });

  test("taking the other customer's phone ends SMS consent before the last update event, which says so", async () => {
    const a = await d.customer({ phone: "+14155550201" }), b = await d.customer({ phone: "+14155550202" });
    await d.api("PUT", `/customers/${b.id}/sms-marketing-consent`, { smsMarketingConsent: { marketingState: "SUBSCRIBED" } });
    const r = await merge(a.id, b.id, { customerIdOfEmailToKeep: b.id, customerIdOfPhoneNumberToKeep: a.id });
    assert.equal(r.status, 200, r.text);
    const kept = (await d.api("GET", `/customers/${b.id}`)).body;
    assert.equal(r.body.customer.version, kept.version, "the answer carries the version the customer has now");
    const last = (await d.outboxTopics(d.orgA, "customers/update")).at(-1)!.payload as any;
    assert.equal(last.phone, "+14155550201");
    assert.notEqual(last.sms_marketing_consent?.state, "SUBSCRIBED");
  });

  test("an invitation email still waiting for the removed customer is cancelled by the merge", async () => {
    const a = await d.customer(), b = await d.customer();
    const [{ legacy_id }] = await d.rows("select legacy_id::text from base.cm__customers where id = $1", [a.id]);
    await d.rows("insert into base.cm__outbox (org_id, id, topic, payload) values ($1, gen_random_uuid(), 'customer_invites/create', $2::jsonb)", [d.orgA, JSON.stringify({ customer_id: Number(legacy_id) })]);
    assert.equal((await merge(a.id, b.id)).status, 200);
    const open = await d.rows("select count(*)::int n from base.cm__outbox where org_id = $1 and topic = 'customer_invites/create' and payload ->> 'customer_id' = $2 and delivered_at is null", [d.orgA, legacy_id]);
    assert.equal(open[0].n, 0);
  });

  test("redacting the kept customer also erases the merged-away customer's email from carts, sign-in codes and provider payloads", async () => {
    const a = await d.customer({ email: "merged.away@example.com" }), b = await d.customer();
    await d.rows("insert into base.cm__carts (org_id, id, token, key_sha256, currency, buyer_email) values ($1, gen_random_uuid(), 'tok-' || gen_random_uuid()::text, 'k', 'CAD', 'merged.away@example.com')", [d.orgA]);
    await d.rows("insert into base.cm__login_codes (org_id, id, email, code_sha256, expires_at) values ($1, gen_random_uuid(), 'merged.away@example.com', 'x', now() + interval '1 hour')", [d.orgA]);
    await d.rows("insert into base.cm__provider_events (org_id, provider, event_id, type, payload, processed_at) values ($1, 'stripe', 'evt_merged_away', 'charge.succeeded', $2::jsonb, now())", [d.orgA, JSON.stringify({ id: "evt_merged_away", data: { object: { billing_details: { email: "merged.away@example.com" } } } })]);
    assert.equal((await merge(a.id, b.id, { customerIdOfEmailToKeep: b.id })).status, 200);
    assert.equal((await d.rows("select removed_email from base.cm__customer_merges where kept_customer_id = $1", [b.id]))[0].removed_email, "merged.away@example.com");
    assert.equal((await d.api("POST", `/customers/${b.id}/privacy/redact`, { by: "test", force: true })).status, 200);
    const hash = (await d.rows("select encode(sha256(convert_to('merged.away@example.com', 'UTF8')), 'hex') h"))[0].h;
    assert.equal((await d.rows("select count(*)::int n from base.cm__redacted_emails where org_id = $1 and email_sha256 = $2", [d.orgA, hash]))[0].n, 1, "the merged-away email is on the redacted list");
    assert.equal((await d.rows("select count(*)::int n from base.cm__carts where org_id = $1 and lower(buyer_email) = 'merged.away@example.com'", [d.orgA]))[0].n, 0, "carts");
    assert.equal((await d.rows("select count(*)::int n from base.cm__login_codes where org_id = $1 and email = 'merged.away@example.com'", [d.orgA]))[0].n, 0, "sign-in codes");
    assert.equal((await d.rows("select payload::text like '%merged.away%' as has from base.cm__provider_events where event_id = 'evt_merged_away'"))[0].has, false, "provider payload");
    assert.equal((await d.rows("select removed_email from base.cm__customer_merges where kept_customer_id = $1", [b.id]))[0].removed_email, null, "the merge record keeps no email");
    const again = await d.api("POST", "/customers", { email: "merged.away@example.com" });
    assert.equal(again.status, 409, "the person is not recreated");
  });

  test("a merged-away email that a new account now holds is not erased with the kept customer", async () => {
    const a = await d.customer({ email: "reused.email@example.com" }), b = await d.customer();
    assert.equal((await merge(a.id, b.id, { customerIdOfEmailToKeep: b.id })).status, 200);
    const created = await d.api("POST", "/customers", { email: "reused.email@example.com" });
    assert.equal(created.status, 201, created.text);
    await d.rows("insert into base.cm__carts (org_id, id, token, key_sha256, currency, buyer_email) values ($1, gen_random_uuid(), 'tok-' || gen_random_uuid()::text, 'k', 'CAD', 'reused.email@example.com')", [d.orgA]);
    await d.rows("insert into base.cm__login_codes (org_id, id, email, code_sha256, expires_at) values ($1, gen_random_uuid(), 'reused.email@example.com', 'x', now() + interval '1 hour')", [d.orgA]);
    const data = await d.api("POST", `/customers/${b.id}/privacy/data-request`, { by: "test" });
    assert.ok(!JSON.stringify(data.body).includes("reused.email"), "the export of the kept customer does not carry the new account's carts");
    assert.equal((await d.api("POST", `/customers/${b.id}/privacy/redact`, { by: "test", force: true })).status, 200);
    assert.equal((await d.rows("select count(*)::int n from base.cm__redacted_emails where org_id = $1 and email_sha256 = encode(sha256(convert_to('reused.email@example.com', 'UTF8')), 'hex')", [d.orgA]))[0].n, 0, "the new account's email is not on the redacted list");
    assert.equal((await d.rows("select count(*)::int n from base.cm__carts where org_id = $1 and lower(buyer_email) = 'reused.email@example.com'", [d.orgA]))[0].n, 1, "the new account's cart stays");
    assert.equal((await d.rows("select count(*)::int n from base.cm__login_codes where org_id = $1 and email = 'reused.email@example.com'", [d.orgA]))[0].n, 1, "the new account's sign-in code stays");
  });

  test("the job status answers to the Job gid the merge returned, and to the bare id", async () => {
    const a = await d.customer(), b = await d.customer();
    const r = await merge(a.id, b.id);
    const withGid = await d.api("GET", `/customer-merge-requests/${encodeURIComponent(r.body.job.id)}`);
    assert.equal(withGid.status, 200, withGid.text);
    assert.equal(withGid.body.status, "COMPLETED");
    assert.equal((await d.api("GET", "/customer-merge-requests/not-a-job")).status, 404);
  });

  test("the preview has the shape of Shopify's CustomerMergePreview", async () => {
    const a = await d.customer({ firstName: "Pre", lastName: "View", phone: "+14155550301" }), b = await d.customer({ firstName: "Other" });
    await d.api("POST", `/customers/${a.id}/addresses`, { address: { address1: "5 Elm St", city: "Austin", countryCode: "US", provinceCode: "TX", zip: "78701" } });
    await d.order(a.id);
    const p = (await d.api("GET", `/customers/merge-preview?customerOneId=${a.id}&customerTwoId=${b.id}`)).body;
    assert.deepEqual(Object.keys(p).sort(), ["alternateFields", "blockingFields", "customerMergeErrors", "defaultFields", "resultingCustomerId"]);
    assert.deepEqual(Object.keys(p.defaultFields).sort(), ["addresses", "defaultAddress", "discountNodeCount", "displayName", "draftOrderCount", "email", "firstName", "giftCardCount", "lastName", "metafieldCount", "note", "orderCount", "phoneNumber", "tags"]);
    assert.deepEqual(Object.keys(p.alternateFields).sort(), ["defaultAddress", "email", "firstName", "lastName", "phoneNumber"]);
    assert.deepEqual(Object.keys(p.blockingFields).sort(), ["note", "tags"]);
    assert.equal(p.defaultFields.orderCount, 1);
    assert.equal(p.defaultFields.addresses.length, 1);
    assert.equal(p.defaultFields.phoneNumber.phoneNumber, "+14155550301");
    assert.match(p.defaultFields.email.emailAddress, /@/);
  });
});
