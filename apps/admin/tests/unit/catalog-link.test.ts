import { expect, it } from "vitest";
import { catalogLink } from "../../src/lib/catalog-link.ts";

it("links only to a saved handle under the configured shop domain", () => {
  expect(catalogLink("shop.example.test", "products", "tea")).toBe("https://shop.example.test/products/tea");
  expect(catalogLink("https://shop.example.test/", "collections", "tea sets")).toBe("https://shop.example.test/collections/tea%20sets");
  expect(catalogLink(null, "products", "tea")).toBeNull();
  expect(catalogLink("shop.example.test", "products", "")).toBeNull();
  expect(catalogLink("shop.example.test", "collections", "..")).toBeNull();
  expect(catalogLink("shop.example.test/other", "collections", "tea")).toBeNull();
});
