import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { newClient, query as accountQuery, signIn } from "../customer/test-support.ts";
import { withTx } from "../db/client.ts";
import { runMigrationFile } from "../db/migration-sql.ts";
import { customerConsents, customers, govRequests, outbox } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { adminGid } from "./gids.ts";

const fields = `id defaultEmailAddress { emailAddress marketingState marketingOptInLevel marketingUpdatedAt validFormat sourceLocation { id } }
  defaultPhoneNumber { phoneNumber smsMarketingConsent { state optInLevel updatedAt collectedFrom sourceLocation { id } } }`;
const read = `query($id:ID!) { customer(id:$id) { ${fields} } }`;
const update = (channel: "Email" | "Sms", selection = fields) =>
  `mutation($input:Customer${channel}MarketingConsentUpdateInput!) {
    result: customer${channel}MarketingConsentUpdate(input:$input) { customer { ${selection} } userErrors { field code message } }
  }`;
const email = (customerId: string, state: string, options = {}) => ({
  input: { customerId, emailMarketingConsent: { marketingState: state, ...options } },
});
const sms = (customerId: string, state: string, options = {}) => ({
  input: { customerId, smsMarketingConsent: { marketingState: state, ...options } },
});

describe("Customer consent through the 2026-10 Admin API", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("customerconsent"); });
  after(async () => { await w.done(); });

  async function call(query: string, variables: Json, token = ADMIN_TOKEN, key: string = randomUUID()) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return { ...await response.json() as Json, request: response.headers.get("x-governance-request") } as Json;
  }

  async function run(query: string, variables: Json, token?: string, key?: string) {
    const result = await call(query, variables, token, key);
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return result.data.result ?? result.data.customer;
  }

  async function seed(legacyId: number, phone: string | null = "+14165550123") {
    const id = randomUUID();
    await w.db.insert(customers).values({ orgId: w.shop.orgId, id, legacyId: BigInt(legacyId), email: `person-${legacyId}@example.test`, phone });
    const where = and(eq(customers.orgId, w.shop.orgId), eq(customers.id, id));
    return {
      id: adminGid("Customer", legacyId), where,
      current: async () => (await w.db.select().from(customers).where(where))[0],
      history: () => w.db.select().from(customerConsents).where(eq(customerConsents.customerId, id)),
    };
  }
  const countEvents = async () => w.db.$count(outbox, and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "customers/marketing_consent_update")));
  const time = "2025-09-02T12:30:00.000Z";

  test("pending email requires a separate decision and a replay cannot restore withdrawn consent", async () => {
    const buyer = await seed(601);
    const { id } = buyer;
    const location = (await call("{ location { id } }", {})).data.location;
    const initial = await run(read, { id });
    assert.equal(initial.defaultEmailAddress.marketingState, "NOT_SUBSCRIBED");
    assert.equal(initial.defaultPhoneNumber.smsMarketingConsent.state, "NEVER_SUBSCRIBED");
    const before = await countEvents();
    const pending = await run(update("Email"), email(id, "PENDING", {
      marketingOptInLevel: "SINGLE_OPT_IN", consentUpdatedAt: time, sourceLocationId: location.id,
    }));
    assert.deepEqual(pending.userErrors, []);
    assert.deepEqual(pending.customer.defaultEmailAddress, {
      emailAddress: "person-601@example.test", marketingState: "PENDING", marketingOptInLevel: "SINGLE_OPT_IN",
      marketingUpdatedAt: time, validFormat: true, sourceLocation: location,
    });
    assert.equal((await buyer.current()).acceptsMarketing, false);
    const migration = await readFile(new URL("../../db/0920_customer_consent_sources.sql", import.meta.url), "utf8");
    const client = await w.t.pool.connect();
    try {
      await runMigrationFile(client, migration);
    } finally {
      client.release();
    }
    assert.deepEqual(await run(read, { id }), pending.customer);
    const next = email(id, "SUBSCRIBED", { marketingOptInLevel: "CONFIRMED_OPT_IN", consentUpdatedAt: "2025-09-03T12:30:00+00:00" });
    const subscribed = await run(update("Email"), next, ADMIN_TOKEN, "email-subscribe");
    assert.equal(subscribed.customer.defaultEmailAddress.marketingState, "SUBSCRIBED");
    assert.equal(subscribed.customer.defaultEmailAddress.marketingOptInLevel, "CONFIRMED_OPT_IN");
    assert.equal((await buyer.current()).acceptsMarketing, true);
    assert.deepEqual(await run(update("Email"), next, ADMIN_TOKEN, "email-subscribe"), subscribed);
    const unsubscribed = await run(update("Email"), email(id, "UNSUBSCRIBED"));
    assert.equal(unsubscribed.customer.defaultEmailAddress.marketingState, "UNSUBSCRIBED");
    assert.deepEqual(await run(update("Email"), next, ADMIN_TOKEN, "email-subscribe"), unsubscribed);
    assert.deepEqual(await run(read, { id }), unsubscribed.customer);
    assert.equal((await buyer.current()).acceptsMarketing, false);
    assert.equal((await buyer.history()).length, 3);
    assert.equal(await countEvents(), before + 3);
  });

  test("search, segment previews and the signed-in account agree on the active email decision", async () => {
    const buyer = await seed(607, "+14165550127");
    const person = await buyer.current();
    const client = await newClient(w.db, w.shop.orgId);
    const { tokens } = await signIn(w.c, client, person.email);
    const state = async () => {
      const result = await accountQuery(w.c, tokens.access_token, "{ customer { emailAddress { marketingState } } }");
      assert.equal(result.json.errors, undefined);
      return result.json.data.customer.emailAddress.marketingState;
    };
    const check = async (expected: string) => {
      assert.equal(await state(), expected);
      for (const candidate of ["PENDING", "UNSUBSCRIBED", "NOT_SUBSCRIBED", "SUBSCRIBED"]) {
        const search = await run("query($q:String!){ result: customers(first:20, query:$q) { nodes { id } } }", {
          q: `email_marketing_state:${candidate}`,
        });
        assert.equal(search.nodes.some((row: Json) => row.id === buyer.id), expected === candidate, candidate);
        const preview = await w.ok("POST", "/customer-segments/preview", {
          queryAst: { combinator: "all", predicates: [{ field: "email_marketing_state", op: "eq", value: candidate.toLowerCase() }] },
        });
        assert.equal(preview.customers.some((row: Json) => row.id === person.id), expected === candidate, candidate);
      }
    };
    await check("NOT_SUBSCRIBED");
    assert.deepEqual((await run(update("Email"), email(buyer.id, "PENDING", { consentUpdatedAt: time }))).userErrors, []);
    assert.deepEqual((await run(update("Sms"), sms(buyer.id, "UNSUBSCRIBED", { consentUpdatedAt: time }))).userErrors, []);
    // A merge can bring more recent history without moving the active decision.
    await w.db.insert(customerConsents).values({
      orgId: person.orgId, customerId: person.id, id: randomUUID(), channel: "email", source: "admin",
      state: "unsubscribed", consentedAt: new Date("2025-10-01T00:00:00Z"),
    });
    await check("PENDING");
    const optOut = await accountQuery(w.c, tokens.access_token, "mutation { customerEmailMarketingUnsubscribe { userErrors { message } } }");
    assert.deepEqual(optOut.json.data.customerEmailMarketingUnsubscribe.userErrors, []);
    await check("UNSUBSCRIBED");
    await w.db.update(customers).set({ redactedAt: new Date() }).where(buyer.where);
    const afterErase = await run('{ result: customers(first:20, query:"email_marketing_state:UNSUBSCRIBED") { nodes { id } } }', {});
    assert.equal(afterErase.nodes.some((row: Json) => row.id === buyer.id), false);
  });

  test("the same opt-in level on a replacement number does not carry over the old source location or time", async () => {
    const buyer = await seed(608, "+14165550128");
    const location = (await call("{ location { id } }", {})).data.location;
    const input = sms(buyer.id, "SUBSCRIBED", { marketingOptInLevel: "SINGLE_OPT_IN", consentUpdatedAt: time, sourceLocationId: location.id });
    assert.deepEqual((await run(update("Sms"), input)).userErrors, []);
    const person = await buyer.current();
    const at = "2025-10-02T12:30:00.000Z";
    await w.ok("PATCH", `/customers/${person.id}`, {
      phone: "+14165550129", expectedVersion: person.version, source: "admin",
      smsMarketingConsent: { marketingState: "SUBSCRIBED", marketingOptInLevel: "SINGLE_OPT_IN", consentUpdatedAt: at },
    });
    const final = await run(read, { id: buyer.id });
    assert.equal(final.defaultPhoneNumber.phoneNumber, "+14165550129");
    assert.deepEqual(final.defaultPhoneNumber.smsMarketingConsent, {
      state: "SUBSCRIBED", optInLevel: "SINGLE_OPT_IN", updatedAt: at, collectedFrom: "OTHER", sourceLocation: null,
    });
    assert.equal((await buyer.history()).length, 2);
  });

  test("a stale opt-in cannot replace an opted-out phone, and a replacement starts without the old decision", async () => {
    const original = "+14165550130";
    const replacement = "+14165550131";
    const buyer = await seed(609, original);
    const client = await newClient(w.db, w.shop.orgId);
    const { tokens } = await signIn(w.c, client, (await buyer.current()).email);
    const accountPhone = async (phoneNumber: string, state: string) => {
      const result = await accountQuery(w.c, tokens.access_token, "{ customer { phoneNumber { phoneNumber smsMarketingConsent { state } } } }");
      assert.equal(result.json.errors, undefined);
      assert.deepEqual(result.json.data.customer.phoneNumber, { phoneNumber, smsMarketingConsent: { state } });
    };
    await accountPhone(original, "NEVER_SUBSCRIBED");
    const location = (await call("{ location { id } }", {})).data.location;
    const decision = sms(buyer.id, "UNSUBSCRIBED", {
      marketingOptInLevel: "SINGLE_OPT_IN", consentUpdatedAt: time, sourceLocationId: location.id,
    });
    const optedOut = await run(update("Sms"), decision);
    assert.deepEqual(optedOut.userErrors, []);
    await accountPhone(original, "UNSUBSCRIBED");
    const person = await buyer.current();
    const path = `/customers/${person.id}`;
    const patch = { phone: replacement, source: "admin", expectedVersion: person.version };
    const rejected = await w.admin("PATCH", path, {
      ...patch, smsMarketingConsent: { marketingState: "SUBSCRIBED", consentUpdatedAt: "2025-01-01T00:00:00Z" },
    });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.json.userErrors[0].field.at(-1), "consentUpdatedAt");
    assert.deepEqual(await run(read, { id: buyer.id }), optedOut.customer);
    await w.ok("PATCH", path, patch);
    await accountPhone(replacement, "NEVER_SUBSCRIBED");
    const moved = await run(read, { id: buyer.id });
    assert.deepEqual(moved.defaultPhoneNumber.smsMarketingConsent, {
      state: "NEVER_SUBSCRIBED", optInLevel: null, sourceLocation: null, updatedAt: null, collectedFrom: null,
    });
    assert.equal((await buyer.history()).length, 1);
    for (const state of ["PENDING", "SUBSCRIBED"]) {
      assert.deepEqual((await run(update("Sms"), sms(buyer.id, state))).userErrors, []);
      await accountPhone(replacement, state);
    }
  });

  test("SMS state, opt-in, source location and consent time round trip independently of email", async () => {
    const buyer = await seed(602);
    const location = (await call("{ location { id } }", {})).data.location;
    const input = sms(buyer.id, "SUBSCRIBED", { marketingOptInLevel: "SINGLE_OPT_IN", consentUpdatedAt: time, sourceLocationId: location.id });
    const first = await run(update("Sms"), input, ADMIN_TOKEN, "sms-1");
    assert.deepEqual(first.userErrors, []);
    assert.deepEqual(first.customer.defaultPhoneNumber.smsMarketingConsent, {
      state: "SUBSCRIBED", optInLevel: "SINGLE_OPT_IN", updatedAt: time, collectedFrom: "OTHER", sourceLocation: location,
    });
    assert.equal(first.customer.defaultEmailAddress.marketingState, "NOT_SUBSCRIBED");
    assert.deepEqual(first.customer, await run(read, { id: buyer.id }));
    assert.deepEqual(first, await run(update("Sms"), input));
    const conflict = await run(update("Sms"), sms(buyer.id, "UNSUBSCRIBED"), ADMIN_TOKEN, "sms-1");
    assert.equal(conflict.userErrors[0].code, "INVALID");
    await w.db.update(customers).set({ redactedAt: new Date() }).where(buyer.where);
    const replay = await run(update("Sms"), input, ADMIN_TOKEN, "sms-1");
    assert.equal(replay.customer, null);
    assert.equal((await buyer.history()).length, 1);
  });

  test("unknown locations, stale decisions, invalid contact details and read-only states cannot change consent", async () => {
    const buyer = await seed(603, null);
    const noPhone = await run(update("Sms"), sms(buyer.id, "SUBSCRIBED"));
    assert.deepEqual(noPhone.userErrors[0].field, ["input", "customerId"]);
    const other = await seedShop(w.db);
    const location = adminGid("Location", other.locationId);
    const foreign = await run(update("Email"), email(buyer.id, "PENDING", { sourceLocationId: location }));
    assert.deepEqual(foreign.userErrors[0].field, ["input", "emailMarketingConsent", "sourceLocationId"]);
    const both = await seed(605, "+14165550125");
    for (const [channel, decision] of [["Email", email], ["Sms", sms]] as const) {
      const document = update(channel);
      const start = await run(document, decision(both.id, "UNSUBSCRIBED", { consentUpdatedAt: time }));
      assert.deepEqual(start.userErrors, []);
      for (const when of ["2024-01-01T00:00:00Z", time, "2099-01-01T00:00:00Z", "yesterday", "2025-11-31T00:00:00Z", "2025-12"]) {
        const rejected = await run(document, decision(both.id, "SUBSCRIBED", { consentUpdatedAt: when }));
        assert.equal(rejected.customer, null);
        assert.equal(rejected.userErrors[0].field.at(-1), "consentUpdatedAt");
      }
      const invalid = await run(document, decision(both.id, "NOT_SUBSCRIBED"));
      assert.equal(invalid.userErrors[0].code, "INCLUSION");
    }
    assert.equal((await both.history()).length, 2);
    assert.equal((await buyer.history()).length, 0);
  });

  test("scopes and shop boundaries are checked before the write, and approval cannot move consent to another recipient", async () => {
    const buyer = await seed(606, "+14165550126");
    const org = w.shop.orgId;
    const owner = await createKey(w.db, { orgId: org, kind: "person", role: "owner", display: "Install" });
    const agent = (await createKey(w.db, { orgId: org, kind: "agent", onBehalfOf: owner.id, display: "Agent" })).key;
    const other = await seedShop(w.db);
    const outsider = (await createKey(w.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Another" })).key;
    const tokenWith = (scope: string) => withTx(w.db, async tx => {
      const app = await createApp(tx, org, { title: `Consent ${scope}`, kind: "custom", scopes: [scope] }, "test");
      return (await installApp(tx, org, app.id, [scope], { display: "Test", keyId: owner.id }, { merge: false })).token!.token;
    });
    const document = update("Email", "id");
    const input = email(buyer.id, "SUBSCRIBED");
    assert.equal((await call(document, input, await tokenWith("read_customers"))).errors[0].extensions.code, "ACCESS_DENIED");
    assert.match((await run(document, input, agent)).userErrors[0].message, /Customer data access/);
    assert.match((await run(document, input, outsider)).userErrors[0].message, /Customer not found/);
    const pending = await call(document, input, await tokenWith("write_customers"));
    assert.equal(pending.data.result.userErrors[0].code, "PENDING_APPROVAL");
    await w.db.update(customers).set({ email: "new@example.test", version: 2 }).where(buyer.where);
    await w.ok("POST", `/approvals/${pending.request}/approve`, {});
    const [receipt] = await w.db.select().from(govRequests).where(eq(govRequests.id, pending.request));
    assert.equal(receipt.status, "failed");
    assert.equal((await buyer.history()).length, 0);
  });
});
