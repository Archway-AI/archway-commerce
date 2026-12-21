import type { ContentRecord } from "./cms.ts";
import { engineOrgFetch, type EngineResult } from "./engine.ts";
import type { SessionData } from "./session.ts";

type List = { pages?: ContentRecord[]; articles?: ContentRecord[]; blogs?: ContentRecord[]; pageInfo?: { nextCursor: string | null } };

export async function readContentList(session: SessionData, resource: "pages" | "articles" | "blogs" | "landing-pages") {
  const records: ContentRecord[] = [];
  const key = resource === "landing-pages" ? "pages" : resource;
  let cursor: string | null = null;
  do {
    const result: EngineResult<List> = await engineOrgFetch<List>(session, `/${resource}?first=100${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`);
    if (!result.ok) throw new Error("Could not load content for this store. Reload to try again.");
    records.push(...(result.data[key] ?? []));
    cursor = result.data.pageInfo?.nextCursor ?? null;
  } while (cursor);
  return records;
}
