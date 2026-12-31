import type { Metadata } from "next";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { AdminFileItem } from "../../../../lib/files-editor.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { FilesManager } from "./files-manager.tsx";

export const metadata: Metadata = { title: "Files" };
export const dynamic = "force-dynamic";

export default async function ContentFilesPage() {
  const session = await requireServerSession();
  const [res, timeZone] = await Promise.all([
    engineOrgFetch<{ files: AdminFileItem[] }>(session, "/files"),
    getShopTimezone(session),
  ]);

  return <FilesManager files={res.ok ? res.data.files : []} timeZone={timeZone} loadError={res.ok ? null : res.error} />;
}
