import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { govPolicy } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import type { Json } from "../orders/test-support.ts";
import { adminGid } from "./gids.ts";

const read = `query($id:ID!) { result:product(id:$id) {
  featuredMedia { id } media(first:10) { nodes { id } }
  variants(first:10) { nodes { id media(first:1) { nodes { id } } } }
} }`;
const reorder = `mutation($id:ID!,$moves:[MoveInput!]!){
  result:productReorderMedia(id:$id,moves:$moves){ job{id done} userErrors:mediaUserErrors{code field message} }
}`;
const job = "query($id:ID!){ result:job(id:$id){id done} }";
const append = `mutation($id:ID!,$links:[ProductVariantAppendMediaInput!]!){
  result:productVariantAppendMedia(productId:$id,variantMedia:$links) {
    productVariants { id media(first:1) { nodes { id } } } userErrors { code field message }
  }
}`;
const detach = append.replaceAll("Append", "Detach");
const link = (variantId: string, ...mediaIds: string[]) => ({ variantId, mediaIds });

describe("product media through Admin GraphQL", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("agql_product_media"); });
  after(async () => { await s.dropAll(); });

  async function call(query: string, variables: Json, key: string = randomUUID(), token = ADMIN_TOKEN) {
    const response = await s.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    const body = await response.json() as Json;
    assert.equal(response.status, 200);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data.result;
  }

  async function create(handle: string) {
    const variants = ["S", "M"].map(value => ({ options: [{ name: "Size", value }], priceMinor: 1500 }));
    const row = await s.ok("POST", "/products", { handle, title: handle, variants }, 201);
    const media = ["a", "b", "c"].map(name => ({ originalSource: `https://example.com/${handle}/${name}.jpg` }));
    await s.ok("PUT", `/products/${row.id}/media`, { media });
    const id = adminGid("Product", row.legacyId);
    const product = await call(read, { id });
    const [a, b, c] = product.media.nodes;
    const [first, second] = product.variants.nodes;
    return { id, a, b, c, first, second };
  }

  test("sequential zero-based moves preserve IDs and return a durable, caller-scoped receipt", async () => {
    const { id, a, b, c } = await create("gallery");
    const args = { id, moves: [{ id: a.id, newPosition: "9" }, { id: c.id, newPosition: "0" }] };
    const key = randomUUID();
    const receipt = await call(reorder, args, key);
    assert.deepEqual(receipt.userErrors, []);
    assert.equal(receipt.job.done, true);
    assert.deepEqual(await call(reorder, args, key), receipt);
    const fresh = await call(read, { id });
    assert.deepEqual(fresh.media.nodes, [c, b, a]);
    assert.deepEqual(fresh.featuredMedia, c);
    assert.deepEqual(await call(job, { id: receipt.job.id }), receipt.job);
    const other = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Other" });
    assert.equal(await call(job, { id: receipt.job.id }, undefined, other.key), null);
    const invalid = await call(reorder, { id, moves: [{ id: b.id.replace("MediaImage", "Video"), newPosition: 0 }] });
    assert.equal(invalid.userErrors[0].code, "MEDIA_DOES_NOT_EXIST_ON_PRODUCT");
  });

  test("batch links are atomic, replayable and never remove the media from their product", async () => {
    const { id, a, b, c, first, second } = await create("shirts");
    const other = await create("hats");
    const args = { id, links: [link(second.id, b.id), link(first.id, a.id)] };
    const change = (links: Json[]) => call(append, { id, links });
    assert.equal((await change([link(first.id, other.a.id)])).userErrors[0].code, "MEDIA_DOES_NOT_EXIST_ON_PRODUCT");
    assert.equal((await change([link(first.id, a.id, b.id)])).userErrors[0].code, "TOO_MANY_MEDIA_PER_INPUT_PAIR");
    assert.equal((await change([link(first.id, a.id), link(first.id, b.id)])).userErrors[0].code, "PRODUCT_VARIANT_SPECIFIED_MULTIPLE_TIMES");
    const key = randomUUID();
    const result = await call(append, args, key);
    assert.deepEqual(result.userErrors, []);
    assert.deepEqual(result.productVariants, [{ id: second.id, media: { nodes: [b] } }, { id: first.id, media: { nodes: [a] } }]);
    assert.deepEqual(await call(append, args, key), result);
    assert.equal((await change([link(first.id, b.id)])).userErrors[0].code, "PRODUCT_VARIANT_ALREADY_HAS_MEDIA");
    const refused = await call(detach, { id, links: [link(first.id, a.id), link(second.id, c.id)] });
    assert.equal(refused.userErrors[0].code, "MEDIA_IS_NOT_ATTACHED_TO_VARIANT");
    assert.deepEqual((await call(read, { id })).variants.nodes[0].media.nodes, [a]);
    const unlink = randomUUID();
    const done = await call(detach, args, unlink);
    assert.deepEqual(done.userErrors, []);
    assert.deepEqual(await call(detach, args, unlink), done);
    const fresh = await call(read, { id });
    assert.deepEqual(fresh.variants.nodes, [first, second]);
    assert.deepEqual(fresh.media.nodes, [a, b, c]);
  });

  test("an approval cannot overwrite a reorder since submission, even with the same product version", async () => {
    const { id, a, b, c } = await create("photos");
    await s.db.insert(govPolicy).values({ orgId: s.orgId, rules: { "cm.product_media.set": { level: 1, twoPeople: true } } });
    const key = randomUUID();
    const args = { id, moves: [{ id: c.id, newPosition: 0 }] };
    assert.equal((await call(reorder, args, key)).userErrors[0].code, "PENDING_APPROVAL");
    const pending = await s.one("select id from base.cm__gov_requests where org_id = $1 and idempotency_key = $2", [s.orgId, key]);
    const approver = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "staff", display: "Reviewer" });
    const approve = (request: string) => s.admin("POST", `/approvals/${request}/approve`, {}, approver.key);
    const newer = randomUUID();
    await call(reorder, { id, moves: [{ id: b.id, newPosition: 0 }] }, newer);
    const current = await s.one("select id from base.cm__gov_requests where org_id = $1 and idempotency_key = $2", [s.orgId, newer]);
    assert.equal((await approve(current.id)).status, 200);
    assert.equal((await approve(pending.id)).status, 200);
    assert.equal((await s.one("select status from base.cm__gov_requests where org_id = $1 and id = $2", [s.orgId, pending.id])).status, "failed");
    assert.deepEqual((await call(read, { id })).media.nodes, [b, a, c]);
  });

  test("productReorderMedia populates non-nullable userErrors alongside mediaUserErrors on success, validation, and governance paths", async () => {
    const reorderBoth = `mutation($id:ID!,$moves:[MoveInput!]!){
      result:productReorderMedia(id:$id,moves:$moves){
        job { id done }
        mediaUserErrors { code field message }
        userErrors { field message }
      }
    }`;
    await s.db.delete(govPolicy);
    const { id, a, b, c } = await create("dual-errors");

    // Success path: both mediaUserErrors and deprecated userErrors must be non-null empty arrays.
    const ok = await call(reorderBoth, { id, moves: [{ id: c.id, newPosition: "0" }] });
    assert.equal(ok.job.done, true);
    assert.deepEqual(ok.mediaUserErrors, []);
    assert.deepEqual(ok.userErrors, []);

    // Validation/write error path: both error arrays populated with the same error.
    const invalid = await call(reorderBoth, { id, moves: [{ id: b.id.replace("MediaImage", "Video"), newPosition: "0" }] });
    assert.equal(invalid.job, null);
    assert.equal(invalid.mediaUserErrors[0].code, "MEDIA_DOES_NOT_EXIST_ON_PRODUCT");
    assert.deepEqual(invalid.userErrors, [{ field: invalid.mediaUserErrors[0].field, message: invalid.mediaUserErrors[0].message }]);

    // Governance error path (pending approval): both error arrays populated without GraphQL nullability errors.
    await s.db.insert(govPolicy).values({ orgId: s.orgId, rules: { "cm.product_media.set": { level: 1, twoPeople: true } } });
    const pending = await call(reorderBoth, { id, moves: [{ id: a.id, newPosition: "0" }] });
    assert.equal(pending.job, null);
    assert.equal(pending.mediaUserErrors[0].code, "PENDING_APPROVAL");
    assert.deepEqual(pending.userErrors, [{ field: pending.mediaUserErrors[0].field, message: pending.mediaUserErrors[0].message }]);
  });
});
