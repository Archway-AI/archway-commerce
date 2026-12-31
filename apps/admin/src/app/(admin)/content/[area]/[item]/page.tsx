import { notFound, redirect } from "next/navigation";
import { CONTENT_AREAS, isContentArea, type ContentRecord, sectionChoice, type LandingSection, type SectionDefinition, type SectionReferences } from "@/lib/cms.ts";
import { readContentList } from "@/lib/cms-reads.ts";
import { engineOrgFetch } from "@/lib/engine.ts";
import { requireServerSession } from "@/lib/principal.ts";
import type { MenuDetail } from "@/lib/menu.ts";
import { MenuEditor } from "../../menu-editor.tsx";
import { ContentEditor } from "../../content-editor.tsx";

export default async function EditContent({ params }: { params: Promise<{ area: string; item: string }> }) {
  const { area, item } = await params;
  // Older links used the blog post path /content/articles/<id>.
  if (area === "articles") redirect(`/content/blog-posts/${encodeURIComponent(item)}`);
  if (!isContentArea(area) && area !== "menus") notFound();
  const session = await requireServerSession();
  if (area === "menus") {
    const menu = await engineOrgFetch<MenuDetail>(session, `/menus/${encodeURIComponent(item)}`);
    if (!menu.ok) {
      if (menu.status === 404 || menu.status === 400) notFound();
      throw new Error("Could not load this menu. Reload to try again.");
    }
    return <MenuEditor key={menu.data.id} initial={menu.data} />;
  }
  const isLanding = area === "landing-pages";
  const existing = item !== "new";
  const [record, blogs, landing, definitions, neighbors] = await Promise.all([
    existing ? engineOrgFetch<ContentRecord>(session, `/${CONTENT_AREAS[area].resource}/${encodeURIComponent(item)}`) : null,
    area === "blog-posts" ? readContentList(session, "blogs") : [],
    existing && isLanding ? engineOrgFetch<{ sections: LandingSection[]; references: SectionReferences; previous: string | null; next: string | null }>(session, `/landing-pages/${encodeURIComponent(item)}?references=selected`) : null,
    existing && isLanding ? engineOrgFetch<{ definitions: SectionDefinition[] }>(session, "/section-types") : null,
    existing && !isLanding ? readContentList(session, CONTENT_AREAS[area].resource) : [],
  ]);
  if (record && !record.ok && record.status === 404) notFound();
  if ((record && !record.ok) || (landing && !landing.ok) || (definitions && !definitions.ok)) {
    throw new Error("Could not load the editor. Reload to try again.");
  }
  const choices = (landing?.data.sections ?? []).map(s => sectionChoice(s, definitions?.data.definitions ?? []));
  const index = neighbors.findIndex(item => item.id === record?.data.id);
  return <ContentEditor now={new Date().getTime()} previous={landing?.data.previous ?? neighbors[index - 1]?.id ?? null} next={landing?.data.next ?? (index >= 0 ? neighbors[index + 1]?.id ?? null : null)} key={`${item}-${record?.data.version ?? 0}`} area={area} initial={record?.data ?? null}
    blogs={blogs.map(({ id, title }) => ({ id, title }))} choices={choices} definitions={definitions?.data.definitions ?? []}
    references={landing?.data.references ?? { files: [], products: [], collections: [], faqItems: [] }} order={landing?.data.sections.map(s => s.gid) ?? []} />;
}
