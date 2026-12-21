// Integration tests for governed Stripe Tax registration & origin admin routes:
// governance metadata, unconfigured shop (503 no_executor), owner direct L1 execution,
// agent/staff L1 approval flow, idempotency replay, outbox shop/update events, and validation/error mapping.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { adminRoutes } from "../admin/routes.ts";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { EVENT_CATALOGUE } from "../events/catalogue.ts";
import { ACTION_ENTRIES } from "../events/manifest.ts";
import { problems } from "../events/schema.ts";
import { ACTIONS } from "../governance/actions.ts";
import type { ActionName } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { createKey } from "../governance/keys.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { setLogSink } from "../ops/log.ts";
import { StubTaxRegistrations, TaxRegistrationError } from "./registrations.ts";
import type { TaxRegistrationPort } from "./registrations.ts";

type Json = any;

const TAX_ACTIONS = [
  "cm.tax.add_registration",
  "cm.tax.expire_registration",
  "cm.tax.set_origin",
] as const satisfies readonly ActionName[];

function spyPort(inner: TaxRegistrationPort) {
  const counts = { listRegistrations: 0, addRegistration: 0, expireRegistration: 0, getOrigin: 0, setOrigin: 0 };
  const port: TaxRegistrationPort = {
    listRegistrations: (filter) => { counts.listRegistrations++; return inner.listRegistrations(filter); },
    addRegistration: (input, key) => { counts.addRegistration++; return inner.addRegistration(input, key); },
    expireRegistration: (id, exp, key) => { counts.expireRegistration++; return inner.expireRegistration(id, exp, key); },
    getOrigin: () => { counts.getOrigin++; return inner.getOrigin(); },
    setOrigin: (input, key) => { counts.setOrigin++; return inner.setOrigin(input, key); },
  };
  return { port, counts };
}

describe("tax registrations and origin admin API", () => {
  test("governance metadata: actions, policy, manifest, and conditional executors", () => {
    const without = buildExecutors({});
    const withPort = buildExecutors({ taxRegistrations: new StubTaxRegistrations() });

    for (const action of TAX_ACTIONS) {
      assert.equal(ACTIONS[action].movesMoney, false, `${action} moves no money`);
      assert.deepEqual(DEFAULT_RULES[action], { level: 1 }, `${action} defaults to level 1`);
      assert.ok(ACTION_ENTRIES[action], `${action} is listed in ACTION_ENTRIES`);
      assert.equal(without[action], undefined, `${action} has no executor when taxRegistrations is omitted`);
      assert.equal(typeof withPort[action], "function", `${action} has an executor when taxRegistrations is supplied`);
    }
  });

  describe("through the admin routes and database", () => {
    let t: Awaited<ReturnType<typeof testDatabase>>;
    let orgId: string;
    let ownerKey: string;
    let staffKey: string;
    let agentKey: string;
    let restoreLog: () => void;

    before(async () => {
      restoreLog = setLogSink(() => {});
      t = await testDatabase("taxadm");
      const shop = await seedShop(t.db);
      orgId = shop.orgId;
      const owner = await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Owner" });
      const staff = await createKey(t.db, { orgId, kind: "person", role: "staff", display: "Staff" });
      const agent = await createKey(t.db, { orgId, kind: "agent", display: "Tax Agent", onBehalfOf: staff.id });
      ownerKey = owner.key;
      staffKey = staff.key;
      agentKey = agent.key;
    });

    after(async () => {
      await t.drop();
      restoreLog();
    });

    const req = async (
      app: ReturnType<typeof adminRoutes>,
      method: string,
      path: string,
      opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
    ) => {
      const res = await app.request(`/admin/v1/orgs/${orgId}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${opts.token ?? ownerKey}`,
          "content-type": "application/json",
          ...(opts.headers ?? {}),
        },
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      });
      return {
        status: res.status,
        json: (await res.json()) as Json,
        requestId: res.headers.get("x-governance-request"),
      };
    };

    const govCount = async (action?: string) => {
      const { rows } = action
        ? await t.pool.query<{ n: number }>("select count(*)::int as n from base.cm__gov_requests where org_id = $1 and action = $2", [orgId, action])
        : await t.pool.query<{ n: number }>("select count(*)::int as n from base.cm__gov_requests where org_id = $1", [orgId]);
      return rows[0].n;
    };

    const outboxRows = async () => {
      const { rows } = await t.pool.query<{ id: string; topic: string; payload: Record<string, unknown> }>(
        "select id, topic, payload from base.cm__outbox where org_id = $1 and topic = 'shop/update' order by created_at, id",
        [orgId],
      );
      return rows;
    };

    test("unconfigured shop reports configured: false on reads and 503 no_executor on writes without storing requests", async () => {
      const app = adminRoutes(t.db, {});
      const before = await govCount();

      const regs = await req(app, "GET", "/tax/registrations");
      assert.equal(regs.status, 200);
      assert.deepEqual(regs.json, { configured: false, registrations: [], hasMore: false });

      const origin = await req(app, "GET", "/tax/origin");
      assert.equal(origin.status, 200);
      assert.deepEqual(origin.json, { configured: false, origin: null });

      const add = await req(app, "POST", "/tax/registrations", { body: { country: "US", state: "CA" } });
      assert.equal(add.status, 503);
      assert.equal(add.json.code, "no_executor");

      const expire = await req(app, "POST", "/tax/registrations/taxreg_1/expire", { body: {} });
      assert.equal(expire.status, 503);
      assert.equal(expire.json.code, "no_executor");

      const setOrigin = await req(app, "PUT", "/tax/origin", { body: { country: "US", state: "CA", city: "San Francisco" } });
      assert.equal(setOrigin.status, 503);
      assert.equal(setOrigin.json.code, "no_executor");

      assert.equal(await govCount(), before, "no governance requests stored when unconfigured");
    });

    test("owner executes directly (L1 self_owner): set origin, add registrations, expire registration, and emit valid shop/update events", async () => {
      const stub = new StubTaxRegistrations();
      const app = adminRoutes(t.db, { taxRegistrations: stub });
      const outboxBefore = (await outboxRows()).length;

      // Initial origin is pending / null
      const initialOrigin = await req(app, "GET", "/tax/origin");
      assert.equal(initialOrigin.status, 200);
      assert.equal(initialOrigin.json.configured, true);
      assert.equal(initialOrigin.json.status, "pending");
      assert.equal(initialOrigin.json.origin, null);

      // PUT /tax/origin
      const setOrigin = await req(app, "PUT", "/tax/origin", {
        body: {
          country: "us",
          state: "CA",
          city: "San Francisco",
          line1: "123 Market St",
          line2: "",
          postalCode: "94105",
        },
      });
      assert.equal(setOrigin.status, 200, JSON.stringify(setOrigin.json));
      assert.equal(setOrigin.json.status, "active");
      assert.deepEqual(setOrigin.json.origin, {
        country: "US",
        state: "CA",
        city: "San Francisco",
        line1: "123 Market St",
        line2: null,
        postalCode: "94105",
      });

      const readOrigin = await req(app, "GET", "/tax/origin");
      assert.equal(readOrigin.status, 200);
      assert.equal(readOrigin.json.configured, true);
      assert.equal(readOrigin.json.status, "active");
      assert.deepEqual(readOrigin.json.origin, setOrigin.json.origin);

      // POST /tax/registrations: US-CA, US-NY, CA simplified
      const ca = await req(app, "POST", "/tax/registrations", { body: { country: "us", state: "ca" } });
      assert.equal(ca.status, 201, JSON.stringify(ca.json));
      assert.equal(ca.json.registration.country, "US");
      assert.equal(ca.json.registration.state, "CA");
      assert.equal(ca.json.registration.status, "active");

      const ny = await req(app, "POST", "/tax/registrations", { body: { country: "US", state: "NY" } });
      assert.equal(ny.status, 201, JSON.stringify(ny.json));
      assert.equal(ny.json.registration.country, "US");
      assert.equal(ny.json.registration.state, "NY");

      const canada = await req(app, "POST", "/tax/registrations", { body: { country: "CA", type: "simplified" } });
      assert.equal(canada.status, 201, JSON.stringify(canada.json));
      assert.equal(canada.json.registration.country, "CA");
      assert.equal(canada.json.registration.type, "simplified");
      assert.equal(canada.json.registration.state, null);

      const listAll = await req(app, "GET", "/tax/registrations");
      assert.equal(listAll.status, 200);
      assert.equal(listAll.json.configured, true);
      assert.equal(listAll.json.registrations.length, 3);
      assert.equal(listAll.json.hasMore, false);

      const listActive = await req(app, "GET", "/tax/registrations?status=active");
      assert.equal(listActive.status, 200);
      assert.equal(listActive.json.registrations.length, 3);

      // POST /tax/registrations/:id/expire
      const expired = await req(app, "POST", `/tax/registrations/${ny.json.registration.id}/expire`, { body: {} });
      assert.equal(expired.status, 200, JSON.stringify(expired.json));
      assert.equal(expired.json.registration.id, ny.json.registration.id);
      assert.equal(expired.json.registration.status, "expired");
      assert.equal(typeof expired.json.registration.expiresAt, "number");

      const listExpired = await req(app, "GET", "/tax/registrations?status=expired");
      assert.equal(listExpired.status, 200);
      assert.equal(listExpired.json.registrations.length, 1);
      assert.equal(listExpired.json.registrations[0].id, ny.json.registration.id);

      const listActiveAfter = await req(app, "GET", "/tax/registrations?status=active");
      assert.equal(listActiveAfter.json.registrations.length, 2);

      // Verify outbox shop/update events: 1 set_origin + 3 add_registration + 1 expire_registration = 5
      const emitted = (await outboxRows()).slice(outboxBefore);
      assert.equal(emitted.length, 5);
      assert.deepEqual(
        emitted.map((r) => r.payload.taxAction),
        ["set_origin", "add_registration", "add_registration", "add_registration", "expire_registration"],
      );
      for (const row of emitted) {
        assert.deepEqual(
          problems(EVENT_CATALOGUE["shop/update"].payload, row.payload),
          [],
          `payload matches shop/update schema: ${JSON.stringify(row.payload)}`,
        );
      }

      // Verify governance ledger recorded self_owner execution
      const { rows: govRows } = await t.pool.query<{ action: string; status: string; approval: string }>(
        "select action, status, approval from base.cm__gov_requests where org_id = $1 and action like 'cm.tax.%' order by created_at",
        [orgId],
      );
      assert.equal(govRows.length, 5);
      for (const row of govRows) {
        assert.equal(row.status, "executed");
        assert.equal(row.approval, "self_owner");
      }
    });

    test("agent and staff L1 approval flow waits until owner approves, then executes once and queues shop/update", async () => {
      const stub = new StubTaxRegistrations();
      const { port, counts } = spyPort(stub);
      const app = adminRoutes(t.db, { taxRegistrations: port });
      const outboxBefore = (await outboxRows()).length;

      // Agent asks to add a registration -> 202 pending_approval
      const pendingReg = await req(app, "POST", "/tax/registrations", {
        token: agentKey,
        body: { country: "US", state: "TX" },
      });
      assert.equal(pendingReg.status, 202, JSON.stringify(pendingReg.json));
      assert.equal(pendingReg.json.status, "pending_approval");
      assert.equal(counts.addRegistration, 0, "port is not called while pending");
      assert.equal((await outboxRows()).length, outboxBefore, "no outbox event while pending");

      // Staff asks to set origin -> 202 pending_approval
      const pendingOrigin = await req(app, "PUT", "/tax/origin", {
        token: staffKey,
        body: { country: "US", state: "TX", city: "Austin" },
      });
      assert.equal(pendingOrigin.status, 202, JSON.stringify(pendingOrigin.json));
      assert.equal(pendingOrigin.json.status, "pending_approval");
      assert.equal(counts.setOrigin, 0, "port is not called while pending");
      assert.equal((await outboxRows()).length, outboxBefore, "no outbox event while pending");

      // Owner approves registration
      const approveReg = await req(app, "POST", `/approvals/${pendingReg.json.requestId}/approve`, {
        token: ownerKey,
        body: { note: "Approved TX nexus" },
      });
      assert.equal(approveReg.status, 200, JSON.stringify(approveReg.json));
      assert.equal(counts.addRegistration, 1);

      // Owner approves origin
      const approveOrigin = await req(app, "POST", `/approvals/${pendingOrigin.json.requestId}/approve`, {
        token: ownerKey,
        body: { note: "Approved Austin HQ" },
      });
      assert.equal(approveOrigin.status, 200, JSON.stringify(approveOrigin.json));
      assert.equal(counts.setOrigin, 1);

      const regs = await req(app, "GET", "/tax/registrations");
      assert.equal(regs.json.registrations.length, 1);
      assert.equal(regs.json.registrations[0].state, "TX");

      const origin = await req(app, "GET", "/tax/origin");
      assert.equal(origin.json.origin.city, "Austin");

      const emitted = (await outboxRows()).slice(outboxBefore);
      assert.deepEqual(
        emitted.map((r) => r.payload.taxAction),
        ["add_registration", "set_origin"],
      );
    });

    test("idempotency replay on add_registration, expire_registration, and set_origin calls port once and queues one outbox event", async () => {
      const stub = new StubTaxRegistrations();
      const { port, counts } = spyPort(stub);
      const app = adminRoutes(t.db, { taxRegistrations: port });

      // 1. POST /tax/registrations replay
      const outbox1 = (await outboxRows()).length;
      const addKey = "tax-idem-add-1";
      const add1 = await req(app, "POST", "/tax/registrations", {
        body: { country: "US", state: "WA" },
        headers: { "idempotency-key": addKey },
      });
      const add2 = await req(app, "POST", "/tax/registrations", {
        body: { country: "US", state: "WA" },
        headers: { "idempotency-key": addKey },
      });
      assert.equal(add1.status, 201);
      assert.equal(add2.status, 201);
      assert.deepEqual(add2.json, add1.json);
      assert.equal(add2.requestId, add1.requestId);
      assert.equal(counts.addRegistration, 1);
      assert.equal((await outboxRows()).length, outbox1 + 1);

      // 2. POST /tax/registrations/:id/expire replay
      const regId = add1.json.registration.id;
      const outbox2 = (await outboxRows()).length;
      const expKey = "tax-idem-expire-1";
      const exp1 = await req(app, "POST", `/tax/registrations/${regId}/expire`, {
        body: { expiresAt: "now" },
        headers: { "idempotency-key": expKey },
      });
      const exp2 = await req(app, "POST", `/tax/registrations/${regId}/expire`, {
        body: { expiresAt: "now" },
        headers: { "idempotency-key": expKey },
      });
      assert.equal(exp1.status, 200);
      assert.equal(exp2.status, 200);
      assert.deepEqual(exp2.json, exp1.json);
      assert.equal(exp2.requestId, exp1.requestId);
      assert.equal(counts.expireRegistration, 1);
      assert.equal((await outboxRows()).length, outbox2 + 1);

      // 3. PUT /tax/origin replay
      const outbox3 = (await outboxRows()).length;
      const originKey = "tax-idem-origin-1";
      const orig1 = await req(app, "PUT", "/tax/origin", {
        body: { country: "US", state: "WA", city: "Seattle", postalCode: "98101" },
        headers: { "idempotency-key": originKey },
      });
      const orig2 = await req(app, "PUT", "/tax/origin", {
        body: { country: "US", state: "WA", city: "Seattle", postalCode: "98101" },
        headers: { "idempotency-key": originKey },
      });
      assert.equal(orig1.status, 200);
      assert.equal(orig2.status, 200);
      assert.deepEqual(orig2.json, orig1.json);
      assert.equal(orig2.requestId, orig1.requestId);
      assert.equal(counts.setOrigin, 1);
      assert.equal((await outboxRows()).length, outbox3 + 1);
    });

    test("validation rejects bad inputs with Shopify userErrors before governance is called", async () => {
      const app = adminRoutes(t.db, { taxRegistrations: new StubTaxRegistrations() });
      const before = await govCount();

      const badCountry = await req(app, "POST", "/tax/registrations", { body: { country: "USA", state: "CA" } });
      assert.equal(badCountry.status, 400);
      assert.deepEqual(badCountry.json.userErrors[0].field, ["country"]);
      assert.equal(badCountry.json.userErrors[0].code, "INVALID");

      const usNoState = await req(app, "POST", "/tax/registrations", { body: { country: "US" } });
      assert.equal(usNoState.status, 400);
      assert.deepEqual(usNoState.json.userErrors[0].field, ["state"]);
      assert.equal(usNoState.json.userErrors[0].code, "INVALID");

      const caProvinceNoState = await req(app, "POST", "/tax/registrations", { body: { country: "CA", type: "province_standard" } });
      assert.equal(caProvinceNoState.status, 400);
      assert.deepEqual(caProvinceNoState.json.userErrors[0].field, ["state"]);

      const unknownField = await req(app, "POST", "/tax/registrations", { body: { country: "DE", bogus: true } });
      assert.equal(unknownField.status, 400);
      assert.deepEqual(unknownField.json.userErrors[0].field, ["bogus"]);
      assert.equal(unknownField.json.userErrors[0].code, "INVALID");

      const unknownOriginField = await req(app, "PUT", "/tax/origin", { body: { country: "US", extra: "nope" } });
      assert.equal(unknownOriginField.status, 400);
      assert.deepEqual(unknownOriginField.json.userErrors[0].field, ["extra"]);

      const badStatus = await req(app, "GET", "/tax/registrations?status=bogus");
      assert.equal(badStatus.status, 400);
      assert.deepEqual(badStatus.json.userErrors[0].field, ["status"]);
      assert.equal(badStatus.json.userErrors[0].code, "INVALID");

      const badId = await req(app, "POST", "/tax/registrations/bad!id/expire", { body: {} });
      assert.equal(badId.status, 400);
      assert.deepEqual(badId.json.userErrors[0].field, ["registrationId"]);
      assert.equal(badId.json.userErrors[0].code, "INVALID");

      assert.equal(await govCount(), before, "validation failures never enter the governance ledger");
    });

    test("error mapping: 404 on unknown registration ID, 502 on upstream Stripe errors, 409 on paymentsShop mismatch", async () => {
      const stub = new StubTaxRegistrations();
      const app = adminRoutes(t.db, { taxRegistrations: stub });

      const missing = await req(app, "POST", "/tax/registrations/taxreg_does_not_exist/expire", { body: {} });
      assert.equal(missing.status, 404, JSON.stringify(missing.json));
      assert.ok(Array.isArray(missing.json.userErrors));

      // Failing port -> 502 on reads and writes
      const failingPort: TaxRegistrationPort = {
        listRegistrations: async () => { throw new TaxRegistrationError(502, "Stripe unavailable"); },
        addRegistration: async () => { throw new TaxRegistrationError(502, "Stripe unavailable"); },
        expireRegistration: async () => { throw new TaxRegistrationError(502, "Stripe unavailable"); },
        getOrigin: async () => { throw new TaxRegistrationError(502, "Stripe unavailable"); },
        setOrigin: async () => { throw new TaxRegistrationError(502, "Stripe unavailable"); },
      };
      const failingApp = adminRoutes(t.db, { taxRegistrations: failingPort });

      const readRegs502 = await req(failingApp, "GET", "/tax/registrations");
      assert.equal(readRegs502.status, 502);
      assert.match(readRegs502.json.error, /Stripe:/);

      const readOrigin502 = await req(failingApp, "GET", "/tax/origin");
      assert.equal(readOrigin502.status, 502);
      assert.match(readOrigin502.json.error, /Stripe:/);

      const writeAdd502 = await req(failingApp, "POST", "/tax/registrations", { body: { country: "DE" } });
      assert.equal(writeAdd502.status, 502);
      // The error contract (src/http/errors.ts) puts every upstream failure in userErrors too.
      assert.deepEqual(writeAdd502.json.userErrors?.map((e: { code: string }) => e.code), ["UPSTREAM_ERROR"]);

      const writeExpire502 = await req(failingApp, "POST", "/tax/registrations/taxreg_1/expire", { body: {} });
      assert.equal(writeExpire502.status, 502);

      const writeOrigin502 = await req(failingApp, "PUT", "/tax/origin", { body: { country: "DE" } });
      assert.equal(writeOrigin502.status, 502);

      // paymentsShop mismatch -> 409 PAYMENTS_SHOP_MISMATCH
      const otherShop = "00000000-0000-4000-8000-000000000099";
      const wrongShopRuntime = runtimeFor(t.db, standaloneGovernance(t.db), {
        taxRegistrations: new StubTaxRegistrations(),
        paymentsShop: otherShop,
      });
      const wrongShopApp = adminRoutes(t.db, { runtime: wrongShopRuntime, taxRegistrations: new StubTaxRegistrations() });
      const mismatch = await req(wrongShopApp, "PUT", "/tax/origin", { body: { country: "DE" } });
      assert.equal(mismatch.status, 409);
      assert.equal(mismatch.json.userErrors[0].code, "PAYMENTS_SHOP_MISMATCH");
    });
  });
});
