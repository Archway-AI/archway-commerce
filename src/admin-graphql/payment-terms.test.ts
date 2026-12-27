import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { withTx } from "../db/client.ts";
import { renderPayload } from "../events/shopify/render.ts";
import "../events/shopify/orders.ts";
import { paymentGatewayNames } from "../orders/payment-details.ts";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

describe("Admin payment terms", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("terms"); });
  after(async () => { await w.done(); });

  async function draft(pending = true) {
    const d = (await w.ok("POST", "/draft-orders", {
      email: "buyer@example.test", lines: [{ title: "Custom", quantity: 1, priceMinor: 1950 }],
    }, 201)).draftOrder;
    const { order } = await w.ok("POST", `/draft-orders/${d.id}/complete`, { expectedVersion: d.version, paymentPending: pending }, 201);
    return { id: "gid://shopify/Order/" + order.id, number: order.number, raw: order.id };
  }

  async function call(query: string, variables: object, key: string = randomUUID(), token = ADMIN_TOKEN) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    const result = await response.json() as Json;
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return result.data.result;
  }

  const fields = `id paymentTermsName paymentTermsType translatedName due overdue dueInDays
    order { name } paymentSchedules(first:1) {
      nodes { id due createdAt issuedAt dueAt completedAt balanceDue { amount currencyCode } totalBalance { amount } paymentTerms { id } }
      pageInfo { hasNextPage endCursor }
    }`;
  const create = `mutation($id:ID!, $attrs:PaymentTermsCreateInput!) {
    result:paymentTermsCreate(referenceId:$id,paymentTermsAttributes:$attrs) {
      paymentTerms { ${fields} } userErrors { code message field }
    }
  }`;
  const update = `mutation($id:ID!, $attrs:PaymentTermsInput!) {
    result:paymentTermsUpdate(input:{paymentTermsId:$id,paymentTermsAttributes:$attrs}) {
      paymentTerms { ${fields} } userErrors { code message field }
    }
  }`;
  const remove = `mutation($id:ID!) {
    result:paymentTermsDelete(input:{paymentTermsId:$id}) { deletedId userErrors { code message } }
  }`;
  const read = `query($id:ID!) { result:order(id:$id) { paymentGatewayNames paymentTerms { ${fields} } } }`;
  const node = `query($id:ID!) { result:node(id:$id) {
    ... on PaymentTerms { ${fields} } ... on PaymentSchedule { paymentTerms { id } balanceDue { amount } }
    ... on PaymentTermsTemplate { name }
  } }`;
  const receipt = { paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/1" };
  const fixed = { paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/7", paymentSchedules: [{ dueAt: "2099-04-02T05:00:00Z" }] };

  test("net terms follow edits, settle once with the manual sale and stay closed", async () => {
    const templates = await call(`{result:paymentTermsTemplates(paymentTermsType:NET) { id dueInDays description name translatedName }}`, {});
    assert.deepEqual(templates.map((t: Json) => t.dueInDays), [7, 15, 30, 45, 60, 90]);
    const { id, number, raw } = await draft();
    assert.deepEqual(await call(node, { id: templates[2].id }), { name: "Net 30" });
    const attrs = { paymentTermsTemplateId: templates[2].id, paymentSchedules: [{ issuedAt: "2024-01-30T03:00:00+02:00" }] };
    const key = randomUUID();
    const results = await Promise.all([1, 2, 3].map(() => call(create, { id, attrs }, key)));
    const result = await call(create, { id, attrs }, key);
    assert.deepEqual(result.userErrors, []);
    assert.ok(results.some(r => r.paymentTerms?.id === result.paymentTerms.id));
    for (const r of results) {
      if (r.paymentTerms) assert.deepEqual(r, result);
      else assert.match(r.userErrors[0].message, /already being run/);
    }
    const terms = result.paymentTerms;
    assert.equal(terms.paymentTermsName, "Net 30");
    assert.equal(terms.overdue, true);
    const { orgId } = w.shop;
    const order = (await w.t.pool.query("select legacy_id from base.cm__orders where org_id=$1 and id=$2", [orgId, raw])).rows[0];
    const webhook = await renderPayload({ db: w.db, orgId, topic: "orders/updated", shopDomain: "test.example", metafieldNamespaces: [], at: new Date() }, { id: Number(order.legacy_id) }) as Json;
    assert.equal(webhook.payment_terms.payment_terms_name, "Net 30");
    assert.equal(webhook.payment_terms.payment_schedules[0].amount, "19.50");
    const schedule = terms.paymentSchedules.nodes[0];
    assert.equal(schedule.dueAt, "2024-02-29T01:00:00.000Z");
    assert.equal(schedule.paymentTerms.id, terms.id);
    assert.deepEqual(schedule.balanceDue, { amount: "19.5", currencyCode: "CAD" });
    assert.deepEqual(await call(node, { id: terms.id }), terms);
    assert.equal((await call(node, { id: schedule.id })).paymentTerms.id, terms.id);
    assert.equal(terms.paymentSchedules.pageInfo.hasNextPage, false);
    const page = await call(`query($id:ID!,$cursor:String!){result:node(id:$id){...on PaymentTerms{paymentSchedules(first:1,after:$cursor){nodes{id}}}}}`,
      { id: terms.id, cursor: terms.paymentSchedules.pageInfo.endCursor });
    assert.deepEqual(page.paymentSchedules.nodes, []);
    await w.ok("POST", `/orders/${number}/edits`, { by: "owner", changes: [{ op: "add", variantId: w.shop.B.id, quantity: 1 }] }, 201);
    assert.equal((await call(read, { id })).paymentTerms.paymentSchedules.nodes[0].totalBalance.amount, "29.5");
    await w.ok("POST", `/orders/${number}/mark-as-paid`, { id: raw }, 200);
    const paid = await call(read, { id });
    assert.deepEqual(paid.paymentGatewayNames, ["manual"]);
    assert.equal(paid.paymentTerms.due, false);
    assert.equal(paid.paymentTerms.overdue, false);
    assert.ok(paid.paymentTerms.paymentSchedules.nodes[0].completedAt);
    assert.equal(paid.paymentTerms.paymentSchedules.nodes[0].balanceDue.amount, "0.0");
    assert.equal((await call(remove, { id: terms.id })).userErrors[0].code, "PAYMENT_TERMS_DELETE_UNSUCCESSFUL");
    const count = await w.t.pool.query("select count(*) from base.cm__order_payment_schedules where org_id=$1 and order_id=$2", [w.shop.orgId, raw]);
    assert.equal(count.rows[0].count, "0");
  });

  test("gateway names exclude refund-only providers, disputes and voids", () => {
    assert.deepEqual(paymentGatewayNames([
      { kind: "sale", provider: "stripe" }, { kind: "refund", provider: "store_credit" },
      { kind: "void", provider: "braintree" }, { kind: "dispute", provider: "adyen" },
    ]), ["stripe"]);
  });

  test("schedule changes preserve identity and deletion retires both node IDs", async () => {
    const { id } = await draft();
    const key = randomUUID();
    const first = await call(create, { id, attrs: receipt }, key);
    assert.deepEqual(first.userErrors, []);
    assert.equal(first.paymentTerms.due, true);
    assert.equal((await call(create, { id, attrs: fixed }, key)).userErrors[0].code, "PAYMENT_TERMS_CREATION_UNSUCCESSFUL");
    const termsId = first.paymentTerms.id;
    const changed = await call(update, { id: termsId, attrs: fixed });
    assert.deepEqual(changed.userErrors, []);
    assert.equal(changed.paymentTerms.id, termsId);
    assert.equal(changed.paymentTerms.due, false);
    assert.equal(changed.paymentTerms.paymentSchedules.nodes[0].dueAt, "2099-04-02T05:00:00.000Z");
    const onDelivery = await call(update, { id: termsId, attrs: { paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/9" } });
    assert.equal(onDelivery.userErrors[0].code, "PAYMENT_TERMS_UPDATE_UNSUCCESSFUL");
    assert.deepEqual(await call(node, { id: termsId }), changed.paymentTerms);
    const deleteKey = randomUUID();
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await call(remove, { id: termsId }, deleteKey), { deletedId: termsId, userErrors: [] });
    }
    assert.equal(await call(node, { id: termsId }), null);
    assert.equal(await call(node, { id: changed.paymentTerms.paymentSchedules.nodes[0].id }), null);
    assert.equal((await call(read, { id })).paymentTerms, null);
  });

  test("narrowing a grant before approval prevents the pending invoice change", async () => {
    const { id } = await draft();
    const orgId = w.shop.orgId;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const { appId, token } = await withTx(w.db, async tx => {
      const scopes = ["write_payment_terms", "read_orders"];
      const app = await createApp(tx, orgId, { title: "Invoices", kind: "custom", scopes }, "test");
      const grant = await installApp(tx, orgId, app.id, scopes, { display: "Owner", keyId: owner.id }, { merge: false });
      return { appId: app.id, token: grant.token!.token };
    });
    const response = await call(create, { id, attrs: receipt }, undefined, token);
    assert.equal(response.userErrors[0].code, "PENDING_APPROVAL");
    const [pending] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id=$1 and action='cm.order.payment_terms' and status='pending'", [orgId])).rows;
    await w.t.pool.query("update base.cm__app_installations set granted_scopes=array['read_orders'] where org_id=$1 and app_id=$2", [orgId, appId]);
    const approval = await w.admin("POST", `/approvals/${pending.id}/approve`, {});
    assert.equal(approval.json.approval.status, "failed");
    assert.equal((await call(read, { id })).paymentTerms, null);
  });

  test("rejects bad dates, ambiguous invoices, other shops, paid orders and stale approvals", async () => {
    const { id, number } = await draft();
    for (const attrs of [
      { paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/4" },
      { paymentTermsTemplateId: "gid://shopify/PaymentTermsTemplate/7" },
      { ...fixed, paymentSchedules: [{ dueAt: "2027-02-29T12:00:00Z" }] },
      { ...fixed, paymentSchedules: [...fixed.paymentSchedules, ...fixed.paymentSchedules] },
    ]) {
      assert.equal((await call(create, { id, attrs })).userErrors[0].code, "PAYMENT_TERMS_CREATION_UNSUCCESSFUL");
    }
    assert.equal((await call(create, { id: (await draft(false)).id, attrs: receipt })).userErrors[0].code, "PAYMENT_TERMS_CREATION_UNSUCCESSFUL");
    const orgId = w.shop.orgId;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Owner" });
    const agent = await createKey(w.db, { orgId, kind: "agent", onBehalfOf: owner.id, display: "Billing" });
    assert.equal((await call(create, { id, attrs: receipt }, undefined, agent.key)).userErrors[0].code, "PENDING_APPROVAL");
    const [pending] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id=$1 and action='cm.order.payment_terms' and status='pending'", [orgId])).rows;
    await w.ok("POST", `/orders/${number}/edits`, { by: "owner", changes: [{ op: "add", variantId: w.shop.B.id, quantity: 1 }] }, 201);
    assert.equal((await w.admin("POST", `/approvals/${pending.id}/approve`, {})).json.approval.status, "failed");
    const token = await withTx(w.db, async tx => {
      const scopes = ["write_payment_terms"];
      const app = await createApp(tx, orgId, { title: "Terms only", kind: "custom", scopes }, "test");
      const grant = await installApp(tx, orgId, app.id, scopes, { display: "Owner", keyId: owner.id }, { merge: false });
      return grant.token!.token;
    });
    assert.equal((await call(create, { id, attrs: receipt }, undefined, token)).userErrors[0].code, "PAYMENT_TERMS_CREATION_UNSUCCESSFUL");
    const created = await call(create, { id, attrs: receipt });
    const terms = { id: created.paymentTerms.id };
    assert.equal(await call(node, terms, undefined, token), null);
    const other = await orderWorld("terms-other", { shared: w.t });
    const key = await createKey(w.db, { orgId: other.shop.orgId, kind: "person", role: "owner", display: "Other" });
    assert.equal(await call(node, terms, undefined, key.key), null);
    assert.equal((await call(remove, terms, undefined, key.key)).userErrors[0].code, "PAYMENT_TERMS_DELETE_UNSUCCESSFUL");
    assert.deepEqual(await call(node, terms), created.paymentTerms);
  });
});
