// Inputs that m1/v1 (ac63fbe4) accepted and Shopify's redirect docs do not forbid. Each must keep m1/v1's status.
// The file uses only routes m1/v1 already had, so the same assertions run against ac63fbe4 to prove each expectation.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop, type MockShop } from "./test-support.ts";

describe("redirect inputs m1/v1 accepted", () => {
  let shop: MockShop;
  before(async () => { shop = await mockShop("redirect_parity"); });
  after(async () => { await shop?.dropAll(); });

  const accepted: [label: string, path: string, target: string][] = [
    ["stray % in path", "/100%-off", "/sale"],
    ["Latin-1 escape in path", "/caf%E9", "/sale"],
    ["space in path", "/old page", "/new"],
    ["space in target", "/space-target", "/new page"],
    ["backslash in path", "/a\\b", "/x"],
    ["backslash in target", "/backslash-target", "/a\\b"],
    ["tab in path", "/a\tb", "/x"],
    ["trailing space in path", "/trailing ", "/x"],
    ["leading // in path", "//foreign/old", "/x"],
    ["dot segment ../ in path", "/old/../sale", "/x"],
    ["dot segment ./ in path", "/old/./sale", "/x"],
    ["space in absolute target", "/abs-space", "https://exa mple.com/x"],
    ["absolute target without host", "/abs-empty", "https://"],
    ["protocol-relative target", "/proto-relative", "//cdn.example.com/x"],
    ["encoded slash after /a", "/a%2Fb", "/x"],
    ["path without .html to the same URL with .html", "/y", "/y.html"],
  ];

  test("a path ending in .html to the same URL without it is still refused, as Shopify's docs say", async () => {
    const res = await shop.admin("POST", "/redirects", { path: "/x.html", target: "/x" });
    assert.equal(res.status, 400, JSON.stringify(res.json));
  });

  for (const [label, path, target] of accepted) {
    test(`${label} is created`, async () => {
      const res = await shop.admin("POST", "/redirects", { path, target });
      assert.equal(res.status, 201, `${label}: ${JSON.stringify(res.json)}`);
    });
  }

  test("a negative or non-numeric limit lists every redirect, as m1/v1 did", async () => {
    for (let i = 0; i < 3; i++) await shop.ok("POST", "/redirects", { path: `/limit-${i}`, target: "/dest" }, 201);
    const { count } = await shop.one<{ count: string }>("select count(*) from base.cm__url_redirects where org_id = $1", [shop.orgId]);
    for (const query of ["limit=-1", "limit=-5", "limit=abc", "limit=NaN", "limit=-Infinity", "limit=-1&after=0"]) {
      const res = await shop.admin("GET", `/redirects?${query}`);
      assert.equal(res.status, 200, query);
      assert.equal(res.json.redirects.length, Number(count), query);
    }
    for (const [query, length] of [["limit=0", 0], ["limit=", 0], ["limit=-0", 0], ["limit=2", 2], ["limit=1e0", 1]] as const) {
      const res = await shop.admin("GET", `/redirects?${query}`);
      assert.equal(res.status, 200, query);
      assert.equal(res.json.redirects.length, length, query);
    }
  });
});
