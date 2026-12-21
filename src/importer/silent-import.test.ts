// A historical import is silent by default: importing old Shopify orders fires no webhook, email, server-side event or app event,
// while a new web order still does. `liveEvents: true` on the request (or the run, or the job) asks for the events, per import, never shop-wide.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { withTx } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { createSubscription, deliverWebhooks, settleWebhookDeliveries, subscriptionInput } from "../events/webhooks.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { appApi } from "./api.ts";
import { readInputs } from "./files.ts";
import { runImport } from "./run.ts";
import { ADMIN_TOKEN } from "../customer/test-support.ts";

/** Every webhook the local receiver got, by topic: the inline deliverer after an admin write and the scheduled one both send here. */
let received: string[] = [];
const receiver = async (_url: string | URL | Request, init?: RequestInit) => {
  received.push(new Headers(init?.headers).get("x-shopify-topic") ?? "?");
  return new Response(null, { status: 204 });
};
const config = { key: "impsilent-webhook-key", shopDomain: "silent.myshopify.com", allowInsecure: false, fetch: receiver };
const TOPICS = ["orders/create", "orders/paid", "orders/updated", "orders/cancelled", "refunds/create", "fulfillments/create", "customers/create", "customers/update"];

/** Four historical orders: paid and fulfilled for a new buyer, refunded for a buyer the shop knows, partly refunded, and cancelled. */
const history = (tag: string, existing: string) => [
  {
    sourceIdentifier: `${tag}-1`, name: `#${tag}1`, email: `new.${tag}@example.com`, currency: "CAD", processedAt: "2025-03-01T10:00:00Z", financialStatus: "PAID",
    totalMinor: 3000, lineItems: [{ title: "Mug", quantity: 1, priceMinor: 3000 }],
    fulfillments: [{ sourceId: `${tag}-f1`, createdAt: "2025-03-02T10:00:00Z", lineItems: [{ lineIndex: 0, quantity: 1 }] }],
  },
  {
    sourceIdentifier: `${tag}-2`, name: `#${tag}2`, email: existing, currency: "CAD", processedAt: "2025-03-03T10:00:00Z", financialStatus: "REFUNDED",
    totalMinor: 2000, lineItems: [{ title: "Cap", quantity: 1, priceMinor: 2000 }],
    fulfillments: [{ sourceId: `${tag}-f2`, createdAt: "2025-03-04T10:00:00Z", lineItems: [{ lineIndex: 0, quantity: 1 }] }],
    refunds: [{ sourceId: `${tag}-r2`, amountMinor: 2000, createdAt: "2025-03-05T10:00:00Z", lineItems: [{ lineIndex: 0, quantity: 1, subtotalMinor: 2000, taxMinor: 0, restockType: "RETURN" }] }],
  },
  {
    sourceIdentifier: `${tag}-3`, name: `#${tag}3`, email: `third.${tag}@example.com`, currency: "CAD", processedAt: "2025-03-06T10:00:00Z", financialStatus: "PARTIALLY_REFUNDED",
    totalMinor: 5000, lineItems: [{ title: "Tee", quantity: 1, priceMinor: 3000 }, { title: "Sock", quantity: 2, priceMinor: 1000 }],
    fulfillments: [{ sourceId: `${tag}-f3`, createdAt: "2025-03-07T10:00:00Z", lineItems: [{ lineIndex: 0, quantity: 1 }, { lineIndex: 1, quantity: 2 }] }],
    refunds: [{ sourceId: `${tag}-r3`, amountMinor: 1000, createdAt: "2025-03-08T10:00:00Z", lineItems: [{ lineIndex: 1, quantity: 1, subtotalMinor: 1000, taxMinor: 0, restockType: "NO_RESTOCK" }] }],
  },
  {
    sourceIdentifier: `${tag}-4`, name: `#${tag}4`, email: `fourth.${tag}@example.com`, currency: "CAD", processedAt: "2025-03-09T10:00:00Z", financialStatus: "VOIDED",
    cancelledAt: "2025-03-09T12:00:00Z", totalMinor: 1500, lineItems: [{ title: "Pin", quantity: 1, priceMinor: 1500 }],
  },
];

let w: OrderWorld;
const deliver = async () => {
  await settleWebhookDeliveries();
  await deliverWebhooks(w.db, config);
};
const count = (topic: string) => received.filter((t) => t === topic).length;
const outboxRows = async () => (await w.t.pool.query<{ topic: string; payload: Json }>("select topic, payload from base.cm__outbox where org_id = $1 order by created_at, id", [w.shop.orgId])).rows;
const deliveries = async () => Number((await w.t.pool.query("select count(*) n from base.cm__webhook_deliveries where org_id = $1", [w.shop.orgId])).rows[0].n);
const orderSource = async (number: number) => (await w.ok("GET", `/orders/${number}`, undefined)).order.source as string | null;
const restSourceName = async (number: number) => {
  const { rows: [o] } = await w.t.pool.query<{ legacy_id: string }>("select legacy_id from base.cm__orders where org_id = $1 and number = $2", [w.shop.orgId, number]);
  const body = await renderPayload({ db: w.db as Db, orgId: w.shop.orgId, topic: "orders/create", shopDomain: config.shopDomain, metafieldNamespaces: [], at: new Date() }, { id: o.legacy_id }) as Json;
  return body.source_name as string;
};

before(async () => {
  w = await orderWorld("impsilent", { events: config });
  for (const topic of TOPICS) await withTx(w.db, (tx) => createSubscription(tx, w.shop.orgId, config, subscriptionInput({ topic, webhookSubscription: { callbackUrl: `https://hooks.example.test/${topic}` } }, config), true));
  // A customer the shop already has, made by staff (an import names them below).
  await w.ok("POST", "/customers", { email: "known@example.com", firstName: "Known" }, 201);
  await deliver();
});
after(async () => { await w.done(); });

describe("a historical import is silent unless the request asks for live events", () => {
  test("importing paid, refunded, fulfilled and cancelled orders for new and known customers queues no event and sends no webhook or email", async () => {
    const before = (await outboxRows()).length;
    const deliveriesBefore = await deliveries();
    received = [];
    const mailBefore = w.mailbox.sent.length;
    const imported: number[] = [];
    for (const body of history("q", "known@example.com")) imported.push((await w.ok("POST", "/orders/import", body, 201)).number);
    await settleBackgroundEmails();
    await deliver();
    assert.deepEqual((await outboxRows()).slice(before), [], "the import queued outbox rows");
    assert.equal(await deliveries(), deliveriesBefore);
    assert.deepEqual(received, []);
    assert.equal(w.mailbox.sent.length, mailBefore);

    // The orders are there, marked as imported: the order read's source, and Shopify's source_name (none stated: "import").
    for (const number of imported) assert.equal(await orderSource(number), "shopify");
    assert.equal(await restSourceName(imported[0]), "import");

    // One new web order through checkout: the subscriber gets exactly one orders/create, for it.
    const native = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await deliver();
    assert.equal(count("orders/create"), 1);
    assert.equal(await orderSource(native.number), null);
    assert.equal(await restSourceName(native.number), "web");
  });

  test("liveEvents: true queues the import's events, and the subscriber receives them", async () => {
    received = [];
    const before = (await outboxRows()).length;
    for (const body of history("live", "known@example.com")) await w.ok("POST", "/orders/import", { ...body, liveEvents: true }, 201);
    await deliver();
    const topics = (await outboxRows()).slice(before).map((r) => r.topic);
    for (const topic of ["orders/create", "refunds/create", "fulfillments/create", "orders/cancelled", "customers/create"]) assert.ok(topics.includes(topic), topic);
    assert.equal(count("orders/create"), 4);
    assert.equal(count("refunds/create"), 2);
    assert.equal(count("fulfillments/create"), 3);
    assert.equal(count("orders/cancelled"), 1);
  });

  test("a stated source_name is kept; liveEvents takes only true or false", async () => {
    const pos = await w.ok("POST", "/orders/import", { ...history("pos", "known@example.com")[0], sourceName: "pos", liveEvents: false }, 201);
    assert.equal(await restSourceName(pos.number), "pos");
    for (const liveEvents of ["true", 1, null, "yes"]) {
      const res = await w.admin("POST", "/orders/import", { ...history(`bad${String(liveEvents)}`, "known@example.com")[0], liveEvents });
      assert.equal(res.status, 400, `${JSON.stringify(liveEvents)}: ${JSON.stringify(res.json)}`);
    }
  });

  test("an imported customer is silent unless asked; a customer staff create still queues customers/create", async () => {
    const before = (await outboxRows()).length;
    await w.ok("POST", "/customers", { email: "imported.c@example.com", source: "import", addresses: [{ address1: "1 Main St", city: "Ottawa", countryCode: "CA" }], emailMarketingConsent: { marketingState: "SUBSCRIBED" } }, 201);
    assert.deepEqual((await outboxRows()).slice(before), []);
    await w.ok("POST", "/customers", { email: "imported.live@example.com", source: "import", liveEvents: true }, 201);
    await w.ok("POST", "/customers", { email: "staff.made@example.com" }, 201);
    assert.deepEqual((await outboxRows()).slice(before).map((r) => r.topic), ["customers/create", "customers/create"]);
    assert.equal((await w.admin("POST", "/customers", { email: "bad.flag@example.com", source: "import", liveEvents: "yes" })).status, 400);
  });

  test("a CSV import run is silent by default, and liveEvents on the run makes it emit", async () => {
    const csv = (n: string) => [
      "Name,Email,Financial Status,Fulfillment Status,Currency,Created at,Lineitem name,Lineitem quantity,Lineitem price,Subtotal,Shipping,Taxes,Total",
      `#CSV${n},csv${n}@example.com,paid,fulfilled,CAD,2025-01-02 10:00:00 +0000,Hat,1,12.00,12.00,0.00,0.00,12.00`,
    ].join("\n");
    const run = async (n: string, liveEvents?: boolean) => {
      const { drafts } = readInputs({ orders: [`o${n}.csv`] }, "CAD", () => csv(n));
      assert.deepEqual(drafts.errors, []);
      const report = await runImport(drafts, { api: appApi(w.app, w.shop.orgId, ADMIN_TOKEN), dryRun: false, by: "test", record: false, ...(liveEvents === undefined ? {} : { liveEvents }) });
      assert.deepEqual(report.errors, []);
    };
    const before = (await outboxRows()).length;
    await run("1");
    assert.deepEqual((await outboxRows()).slice(before), []);
    await run("2", true);
    assert.ok((await outboxRows()).slice(before).some((r) => r.topic === "orders/create" && r.payload.imported === true));
  });

  test("an Archway History cell cannot ask for live events: the run's flag alone decides (Codex IS1REV1 P3)", async () => {
    const csv = (n: string) => [
      "Name,Email,Financial Status,Fulfillment Status,Currency,Created at,Lineitem name,Lineitem quantity,Lineitem price,Subtotal,Shipping,Taxes,Total,Archway History",
      `#HIST${n},hist${n}@example.com,paid,fulfilled,CAD,2025-01-02 10:00:00 +0000,Hat,1,12.00,12.00,0.00,0.00,12.00,"{""liveEvents"":true}"`,
    ].join("\n");
    const before = (await outboxRows()).length;
    for (const [n, liveEvents] of [["1", undefined], ["2", false]] as const) {
      const { drafts } = readInputs({ orders: [`h${n}.csv`] }, "CAD", () => csv(n));
      assert.deepEqual(drafts.errors, []);
      const report = await runImport(drafts, { api: appApi(w.app, w.shop.orgId, ADMIN_TOKEN), dryRun: false, by: "test", record: false, ...(liveEvents === undefined ? {} : { liveEvents }) });
      assert.deepEqual(report.errors, []);
      assert.ok(report.items.some((i) => i.kind === "order" && i.action === "create"), JSON.stringify(report.items));
    }
    assert.deepEqual((await outboxRows()).slice(before), [], "a history cell turned live events on");
  });

  test("an import job refuses a liveEvents that is not true or false", async () => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/import-jobs`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": "impsilent-job-bad" },
      body: JSON.stringify({ mode: "files", files: { orders: ["Name\n#1\n"] }, dryRun: false, liveEvents: "true" }),
    });
    assert.equal(res.status, 400, await res.text());
  });
});
