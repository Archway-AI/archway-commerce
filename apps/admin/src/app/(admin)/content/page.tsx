import { redirect } from "next/navigation";

// Old links used /content?tab=x. Every content area now has its own path under /content/[area], so the sidebar can highlight it.
const AREAS = new Set(["pages", "blog-posts", "landing-pages", "blogs", "menus", "metaobjects", "files", "redirects"]);

export default async function ContentIndex({ searchParams }: { searchParams: Promise<{ tab?: string }> }): Promise<never> {
  const { tab } = await searchParams;
  if (tab === "articles") redirect("/content/blog-posts");
  redirect(`/content/${tab && AREAS.has(tab) ? tab : "pages"}`);
}
