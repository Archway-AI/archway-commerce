import { expect, it } from "vitest";
import { menuDraft, menuPayload } from "../../src/lib/menu.ts";

it("round-trips nested collection tags and page links using the IDs accepted by PATCH", () => {
  const collectionGid = "gid://shopify/Collection/41";
  const pageGid = "gid://shopify/OnlineStorePage/42";
  const draft = menuDraft({
    title: "Main menu", handle: "main-menu",
    items: [{
      id: "row-1", type: "COLLECTION", title: "Sale", url: null, resourceId: "collection-uuid",
      resourceGid: collectionGid, resourceTitle: "Summer sale", tags: ["summer"], items: [{
        id: "row-2", type: "PAGE", title: "Details", url: null, resourceId: "page-uuid",
        resourceGid: pageGid, resourceTitle: "Sale details", tags: [], items: [],
      }],
    }],
  });
  expect(menuPayload(draft, 7)).toEqual({
    title: "Main menu", handle: "main-menu", expectedVersion: 7,
    items: [{
      type: "COLLECTION", title: "Sale", resourceId: collectionGid, tags: ["summer"],
      items: [{ type: "PAGE", title: "Details", resourceId: pageGid, tags: [], items: [] }],
    }],
  });
});
