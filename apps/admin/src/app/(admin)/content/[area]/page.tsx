import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { CONTENT_AREAS, isContentArea } from "@/lib/cms.ts";
import { readContentList } from "@/lib/cms-reads.ts";
import { requireServerSession } from "@/lib/principal.ts";
import { ContentList } from "../content-list.tsx";
import { isSiteTab, SiteList } from "./site-list.tsx";

export const metadata: Metadata = { title: "Content" };
export const dynamic = "force-dynamic";

// The CMS lists pages, blog posts, landing pages and blogs (src/lib/cms.ts). SiteList handles menus, files
// and redirects (site-list.tsx). Older blog post links use /content/articles.
export default async function ContentIndex({ params, searchParams }: {
  params: Promise<{ area: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { area } = await params;
  if (area === "articles") redirect("/content/blog-posts");
  if (isSiteTab(area)) return (
    <>
      <SiteList tab={area} searchParams={await searchParams} />
      {area === "menus" && (
        <nav aria-label="Menu tools" className="mt-3 text-right text-[13px]">
          <Link href="/content/redirects" className="font-medium underline underline-offset-4">Manage URL redirects</Link>
        </nav>
      )}
    </>
  );
  if (!isContentArea(area)) notFound();
  const session = await requireServerSession();
  const items = await readContentList(session, area === "landing-pages" ? area : CONTENT_AREAS[area].resource);
  return <ContentList area={area} records={items} now={new Date().getTime()} />;
}
