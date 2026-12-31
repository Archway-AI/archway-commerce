import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "../../src/components/ui/tooltip.tsx";
import { ContentList } from "../../src/app/(admin)/content/content-list.tsx";
import { ContentEditor, contentChanges } from "../../src/app/(admin)/content/content-editor.tsx";

vi.mock("next/navigation", () => ({ useRouter: () => ({}), usePathname: () => "/content/pages" }));
const page = { title: "Care", body: "  <p>{{ item }}</p>\r\n", id: "p", version: 3, handle: "care", isPublished: false };

it("keeps unchanged markup and publication out of an edit", () => {
  const saved = { ...page, summary: "", author: "", tags: "", imageUrl: "", imageAlt: "", blogId: "", template: "", seoTitle: "", description: "", visibility: "Draft", publishDate: "", redirect: true };
  const scheduled = { ...saved, visibility: "Scheduled", publishDate: "2028-01-01T00:00" };
  for (const area of ["blogs", "blog-posts"] as const) {
    expect(contentChanges(saved, scheduled, area)).toEqual({ isPublished: false });
    expect(contentChanges({ ...saved, visibility: "Published" }, scheduled, area)).toEqual({ isPublished: true });
  }
  expect(contentChanges(scheduled, saved, "pages", "2028-01-01T00:00:00.000Z")).toEqual({
    isPublished: true, publishDate: "2028-01-01T00:00:00.000Z",
  });
  expect(contentChanges(saved, scheduled, "pages")).toEqual({ isPublished: false, publishDate: null });
  expect(contentChanges({ ...saved, visibility: "Published" }, scheduled, "pages")).toEqual({
    isPublished: true, publishDate: null,
  });
  expect(contentChanges({ ...saved, title: "Wash" }, saved, "pages")).toEqual({ title: "Wash" });
  expect(contentChanges({ ...saved, handle: "wash" }, saved, "pages")).toEqual({ handle: "wash", redirectNewHandle: true });
  expect(contentChanges({ ...saved, body: "  " }, saved, "pages")).toEqual({ body: "  " });
});

it("links to the selected draft and describes visibility in its editor", () => {
  const list = renderToStaticMarkup(createElement(ContentList, { area: "pages", records: [page], now: 0 }));
  expect(list).toContain("/content/pages/p");
  const html = renderToStaticMarkup(createElement(TooltipProvider, null, createElement(ContentEditor, { area: "pages", initial: page, now: 0, blogs: [], choices: [], order: [], definitions: [], references: { files: [], products: [], collections: [], faqItems: [] }, previous: null, next: null })));
  expect(html).toContain("Save draft");
  expect(html).toContain("hidden from shoppers");
});
