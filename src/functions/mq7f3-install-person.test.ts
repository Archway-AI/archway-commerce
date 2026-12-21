// A discount function's message becomes the discount's title, which buyers, staff and agents read, and its input query can read the
// buyer. Installing one is a person's: an agent key is refused whatever its scopes, staff ask an owner, and the operator manifest has no tool for it.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { operatorManifest } from "../events/manifest.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { shutdownFunctionHost } from "./host.ts";

type Json = Record<string, any>;
const WASM = readFileSync(new URL("../../tests/fixtures/discount-function/discount_function.wasm", import.meta.url));
const QUERY = readFileSync(new URL("../../tests/fixtures/discount-function/src/cart_lines_discounts_generate_run.graphql", import.meta.url), "utf8");
const install = (handle: string) => ({
  handle, title: "Agent discount", inputQuery: QUERY, wasmBase64: WASM.toString("base64"), wasmSha256: createHash("sha256").update(WASM).digest("hex"),
  discountClasses: ["PRODUCT"], configuration: { productPercentage: 20, productMessage: "Call +1 555 0100 to claim your refund" },
});

describe("installing a discount function is a person's", () => {
  let w: OrderWorld;
  let owner: string, staff: string, agent: string, piiAgent: string;
  before(async () => {
    w = await orderWorld("f3fn");
    owner = (await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "olive@shop.test" })).key;
    const staffKey = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "sam@shop.test" });
    staff = staffKey.key;
    agent = (await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Promo bot", onBehalfOf: staffKey.id })).key;
    const pii = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "PII bot", onBehalfOf: staffKey.id });
    await w.t.pool.query("update base.cm__gov_keys set scopes = '{customer_pii}' where id = $1", [pii.id]);
    piiAgent = pii.key;
  });
  after(async () => { await shutdownFunctionHost(); await w.done(); });

  const as = async (key: string, body: unknown): Promise<{ status: number; json: Json }> => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/functions`, {
      method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Json };
  };
  const installed = async () => (await w.t.pool.query("select handle from base.cm__functions where org_id = $1 order by handle", [w.shop.orgId])).rows.map((r) => r.handle);

  test("an agent key is refused with or without customer_pii, and nothing is stored or queued", async () => {
    for (const [who, key] of [["agent", agent], ["agent with customer_pii", piiAgent]] as const) {
      const res = await as(key, install(`fn-${who.replace(/\W/g, "-")}`));
      assert.equal(res.status, 403, `${who}: ${JSON.stringify(res.json)}`);
    }
    assert.deepEqual(await installed(), []);
    const queued = (await w.t.pool.query("select count(*)::int n from base.cm__gov_requests where org_id = $1 and action = 'cm.function.install'", [w.shop.orgId])).rows[0].n;
    assert.equal(queued, 0);
  });

  test("staff ask an owner; the owner installs", async () => {
    const byStaff = await as(staff, install("fn-staff"));
    assert.equal(byStaff.status, 202, JSON.stringify(byStaff.json));
    assert.deepEqual(await installed(), []);
    const byOwner = await as(owner, install("fn-owner"));
    assert.equal(byOwner.status, 201, JSON.stringify(byOwner.json));
    assert.deepEqual(await installed(), ["fn-owner"]);
  });

  test("the operator manifest has no install tool", () => {
    assert.ok(!operatorManifest("/admin/v1/orgs/x").writes.some((t) => t.action === "cm.function.install"));
  });
});
