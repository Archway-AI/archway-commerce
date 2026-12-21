// What the section and landing-page actions do when governance lets them run. The content source is the Archway one: the port's other adapters
// publish somewhere else (Studio keeps its own documents) and are driven by their own tooling, not by a Commerce admin write.
import { pageInput, object } from "../../admin/input.ts";
import { updatePage } from "../../admin/catalog.ts";
import type { Params } from "../../governance/port.ts";
import type { Executors } from "../../governance/run.ts";
import type { Write } from "../executors.ts";
import { setLandingSections, sectionsInput } from "./landing.ts";
import { metaobjectInput, updateMetaobject, upsertMetaobject } from "../data.ts";
import { issuePreview } from "./preview.ts";
import { archwayContentSource } from "./source.ts";
import type { ContentKind } from "./source.ts";


export function sectionExecutors(write: Write): Executors {
  const source = archwayContentSource();
  const run = (publish: boolean) => write(200, async (tx, org, p: Params) => {
    if (p.kind === "page" && p.body) {
      return updatePage(tx, org, p.id as string, p.expectedVersion as number, pageInput({ ...object(p.body, "body"), isPublished: publish }));
    }
    if (p.kind === "section" && p.body) {
      const input = { ...metaobjectInput(object(p.body, "body")), status: publish ? "active" as const : "draft" as const };
      if (p.operation === "upsert") return upsertMetaobject(tx, org, input);
      return updateMetaobject(tx, org, p.id as string, p.expectedVersion as number, input);
    }
    const ref = { kind: p.kind as ContentKind, id: p.id as string };
    return publish ? source.publish(tx, org, ref, p.expectedVersion as number) : source.unpublish(tx, org, ref, p.expectedVersion as number);
  });
  return {
    "cm.content.preview": issuePreview,
    "cm.content.publish": run(true),
    "cm.content.unpublish": run(false),
    "cm.landing_page.set_sections": write(200, (tx, org, p) => setLandingSections(tx, org, p.id as string, p.expectedVersion as number, sectionsInput((p.body ?? {}) as Record<string, unknown>))),
  };
}
