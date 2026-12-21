// createdAt on blogs, collections, metaobjects and redirects, and the CREATED_AT sort key on collections, pages and articles (Shopify 2026-10).
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";

let s: MockShop;
before(async () => { s = await mockShop("createdat"); });
after(async () => { await s.dropAll(); });

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

describe("createdAt", () => {
  test("collections, blogs, pages and redirects answer a creation time", async () => {
    const r = await s.gql(`{ collections(first: 5) { nodes { createdAt } } pages(first: 5) { nodes { createdAt } } blogs(first: 5) { nodes { createdAt } } urlRedirects(first: 5) { nodes { createdAt } } }`);
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    for (const key of ["collections", "pages", "blogs", "urlRedirects"]) for (const n of r.data[key].nodes) assert.match(n.createdAt, ISO, key);
    assert.ok(r.data.collections.nodes.length > 0, "the shop has collections");
  });

  test("the CREATED_AT sort key is accepted on collections, pages and articles and orders oldest first", async () => {
    const r = await s.gql(`{ collections(first: 50, sortKey: CREATED_AT) { nodes { createdAt } } pages(first: 50, sortKey: CREATED_AT) { nodes { createdAt } } articles(first: 50, sortKey: CREATED_AT) { nodes { id } } }`);
    assert.equal(r.errors, undefined, JSON.stringify(r.errors));
    for (const key of ["collections", "pages"]) {
      const times = r.data[key].nodes.map((n: { createdAt: string }) => Date.parse(n.createdAt));
      assert.deepEqual(times, [...times].sort((a: number, b: number) => a - b), key);
    }
    const reversed = await s.gql(`{ collections(first: 50, sortKey: CREATED_AT, reverse: true) { nodes { createdAt } } }`);
    const times = reversed.data.collections.nodes.map((n: { createdAt: string }) => Date.parse(n.createdAt));
    assert.deepEqual(times, [...times].sort((a: number, b: number) => b - a));
  });
});
