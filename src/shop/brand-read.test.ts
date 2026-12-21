// GET /shop returns the brand's three image URLs as well as its two texts, so the admin's Brand page can show what cm.brand.set stored.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";

let s: MockShop;
before(async () => { s = await mockShop("brandread"); });
after(async () => { await s.dropAll(); });

test("GET /shop carries the brand logo, square logo and cover URLs, empty until set and kept when only the texts change", async () => {
  const start = (await s.admin("GET", "/shop")).json.brand;
  assert.deepEqual(start, { slogan: null, shortDescription: null, logoUrl: null, squareLogoUrl: null, coverUrl: null });
  await s.ok("PUT", "/brand", { slogan: "Made to last", logoUrl: "https://cdn.example.com/logo.png", squareLogoUrl: "https://cdn.example.com/square.png", coverUrl: "https://cdn.example.com/cover.jpg" });
  assert.deepEqual((await s.admin("GET", "/shop")).json.brand, {
    slogan: "Made to last", shortDescription: null,
    logoUrl: "https://cdn.example.com/logo.png", squareLogoUrl: "https://cdn.example.com/square.png", coverUrl: "https://cdn.example.com/cover.jpg",
  });
  await s.ok("PUT", "/brand", { shortDescription: "Clothes for every day" });
  const kept = (await s.admin("GET", "/shop")).json.brand;
  assert.equal(kept.logoUrl, "https://cdn.example.com/logo.png");
  assert.equal(kept.shortDescription, "Clothes for every day");
  await s.ok("PUT", "/brand", { coverUrl: null });
  assert.equal((await s.admin("GET", "/shop")).json.brand.coverUrl, null);
});
