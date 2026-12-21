// The customer-account writes go through governance like every other admin write: each is a registered action at level 1 (a person approves),
// the owner's own request is self-approved and answers as the route always did, an agent's request waits, and what must not stay in the
// ledger (a new client's secret, the data held about a person) goes back to the caller once and is never stored.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { customerAccountClients, customers, govReceipts, govRequests } from "../db/schema.ts";
import { ACTIONS } from "../governance/actions.ts";
import type { ActionName } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { createKey } from "../governance/keys.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { setLogSink } from "../ops/log.ts";
import { shopNumber } from "./clients.ts";
import { ADMIN_TOKEN, REDIRECT, customerApp, newClient, signIn } from "./test-support.ts";
import type { CustomerTestApp } from "./test-support.ts";
import { seedKey } from "../governance/test-support.ts";

const CUSTOMER_ACTIONS = [
  "cm.customers.data_request", "cm.customers.redact", "cm.customers.record_marketing_consent", "cm.customer_account.register_client", "cm.customer_account.update_client",
] as const;

describe("customer-account writes are governed actions", () => {
  test("each is registered, moves no money, is level 1 and has an executor", () => {
    const executors = buildExecutors({});
    for (const name of CUSTOMER_ACTIONS as readonly ActionName[]) {
      assert.equal(ACTIONS[name].movesMoney, false, name);
      assert.equal(DEFAULT_RULES[name].level, 1, name);
      assert.equal(typeof executors[name], "function", name);
    }
  });

  describe("through the real app", () => {
    let t: Awaited<ReturnType<typeof testDatabase>>;
    let shop: Shop;
    let c: CustomerTestApp;
    let agent: string;
    let restoreLog: () => void;
    before(async () => {
      restoreLog = setLogSink(() => {});
      t = await testDatabase("accgov");
      shop = await seedShop(t.db);
      await seedKey(t.db, shop.orgId, ADMIN_TOKEN);
      c = customerApp(t.db, new FakeStripe());
      const staff = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Staff" });
      agent = (await createKey(t.db, { orgId: shop.orgId, kind: "agent", display: "Bot", onBehalfOf: staff.id })).key;
    });
    after(async () => {
      restoreLog();
      await t.drop();
    });

    const call = (token: string, method: string, path: string, body: Record<string, unknown>) => c.app.request(`/admin/v1/orgs/${shop.orgId}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const requests = (action: string) => t.db.select().from(govRequests).where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.action, action)));

    test("the owner registers a client: the secret comes back once, and neither the request nor its receipts hold it", async () => {
      const res = await call(ADMIN_TOKEN, "POST", "/customer-account/clients", { redirectUris: ["https://gov.shop.test/cb"] });
      assert.equal(res.status, 201);
      const made = await res.json() as { clientId: string; clientSecret: string; redirectUris: string[] };
      assert.ok(made.clientSecret.length >= 32);
      const [request] = await requests("cm.customer_account.register_client");
      assert.deepEqual([request.status, request.approval], ["executed", "self_owner"]);
      const stored = JSON.stringify([request, ...(await t.db.select().from(govReceipts).where(eq(govReceipts.orgId, shop.orgId)))]);
      assert.ok(!stored.includes(made.clientSecret), "the secret is not in the ledger");
      assert.ok(stored.includes(made.clientId));
    });

    test("a secret the caller chose is kept only as a hash, in the stored request too", async () => {
      const chosen = "a-chosen-secret-of-enough-length";
      assert.equal((await call(ADMIN_TOKEN, "POST", "/customer-account/clients", { redirectUris: [REDIRECT], clientId: "shp_chosen_0001", clientSecret: chosen })).status, 201);
      assert.ok(!JSON.stringify(await t.db.select().from(govRequests).where(eq(govRequests.orgId, shop.orgId))).includes(chosen));
      const client = { clientId: "shp_chosen_0001", clientSecret: chosen, shop: shopNumber(shop.orgId) };
      assert.ok((await signIn(c, client, "chosen@example.com")).tokens.access_token, "the client works with the secret that was chosen");
    });

    test("a data request returns what is held to the caller, and the ledger keeps only the request's id", async () => {
      await signIn(c, await newClient(t.db, shop.orgId), "held@example.com");
      const [customer] = await t.db.select().from(customers).where(and(eq(customers.orgId, shop.orgId), eq(customers.email, "held@example.com")));
      const res = await call(ADMIN_TOKEN, "POST", `/customers/${customer.id}/privacy/data-request`, { by: "mike" });
      assert.equal(res.status, 200);
      const data = await res.json() as { requestId: string; customer: { email: string } };
      assert.equal(data.customer.email, "held@example.com");
      const stored = JSON.stringify([await requests("cm.customers.data_request"), await t.db.select().from(govReceipts).where(eq(govReceipts.orgId, shop.orgId))]);
      assert.ok(!stored.includes("held@example.com"), "no personal data in the ledger");
      assert.ok(stored.includes(data.requestId));
    });

    test("an agent's request waits for a person and changes nothing", async () => {
      const before = (await t.db.select().from(customerAccountClients).where(eq(customerAccountClients.orgId, shop.orgId))).length;
      const res = await call(agent, "POST", "/customer-account/clients", { redirectUris: ["https://agent.shop.test/cb"] });
      assert.equal(res.status, 202);
      assert.equal(((await res.json()) as { status: string }).status, "pending_approval");
      assert.equal((await t.db.select().from(customerAccountClients).where(eq(customerAccountClients.orgId, shop.orgId))).length, before);
    });

    describe("a one-time result goes to the requester only (REV-06)", () => {
      let other: string;
      const secretOf = (text: string) => (JSON.parse(text) as { result?: { body?: { clientSecret?: string } } }).result?.body?.clientSecret;
      const asking = async (uri: string) => {
        const res = await call(agent, "POST", "/customer-account/clients", { redirectUris: [uri] });
        assert.equal(res.status, 202);
        return ((await res.json()) as { requestId: string }).requestId;
      };
      before(async () => { other = (await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "staff", display: "Other staff" })).key; });

      test("another key cannot run an approved, unclaimed request and take its secret; the requester can", async () => {
        const id = await asking("https://rev06-execute.shop.test/cb");
        await t.db.update(govRequests).set({ status: "approved", approval: "person", approverId: "someone" }).where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.id, id)));
        const stolen = await call(other, "POST", `/approvals/${id}/execute`, {});
        assert.equal(stolen.status, 403, await stolen.clone().text());
        assert.equal(secretOf(await stolen.text()), undefined);
        const [still] = await t.db.select().from(govRequests).where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.id, id)));
        assert.deepEqual([still.status, still.claimedAt], ["approved", null], "nothing ran");
        const mine = await call(agent, "POST", `/approvals/${id}/execute`, {});
        assert.equal(mine.status, 200);
        assert.ok((secretOf(await mine.text()) ?? "").length >= 32, "the requester gets the secret");
      });

      test("a person approving a request that returns a one-time result does not run it or see the secret; the requester then runs it", async () => {
        const id = await asking("https://rev06-approve.shop.test/cb");
        const approved = await call(other, "POST", `/approvals/${id}/approve`, {});
        assert.equal(approved.status, 200);
        const text = await approved.text();
        assert.equal(secretOf(text), undefined, "the approver is not shown the secret");
        const [row] = await t.db.select().from(govRequests).where(and(eq(govRequests.orgId, shop.orgId), eq(govRequests.id, id)));
        assert.deepEqual([row.status, row.claimedAt], ["approved", null], "approved, and waiting for the requester to run it");
        const mine = await call(agent, "POST", `/approvals/${id}/execute`, {});
        assert.ok((secretOf(await mine.text()) ?? "").length >= 32);
      });
    });

    test("a bad request is refused before governance is asked", async () => {
      const count = async () => (await t.db.select().from(govRequests).where(eq(govRequests.orgId, shop.orgId))).length;
      const before = await count();
      assert.equal((await call(ADMIN_TOKEN, "POST", "/customer-account/clients", { redirectUris: ["http://shop.example/cb"] })).status, 400);
      assert.equal((await call(ADMIN_TOKEN, "POST", `/customers/${crypto.randomUUID()}/privacy/redact`, { by: "mike" })).status, 404);
      assert.equal(await count(), before);
    });
  });
});
