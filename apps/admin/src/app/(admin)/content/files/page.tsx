import { createHash } from "node:crypto";
import type { Metadata } from "next";
import { Page } from "../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { AdminFileItem } from "../../../../lib/files-editor.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import { getShopTimezone } from "../../../../lib/shop-timezone.ts";
import { FilesManager } from "./files-manager.tsx";

export const metadata: Metadata = { title: "Files" };
export const dynamic = "force-dynamic";

export default async function ContentFilesPage() {
  const session = await requireServerSession();
  // A refresh keeps the last result only for the same store, operator and grants.
  const { principal } = session;
  const scope = createHash("sha256").update(JSON.stringify([
    principal.orgId, principal.consoleStoreId, principal.id, principal.role, principal.scopes,
  ])).digest("hex");
  const [res, timeZone] = await Promise.all([
    engineOrgFetch<{ files: AdminFileItem[] }>(session, "/files"),
    getShopTimezone(session),
  ]);

  return (
    <Page title="Files">
      {!res.ok && (
        <div role="alert" className="banner banner-err mb-4">
          Could not load files: {res.error}
        </div>
      )}
      <FilesManager key={scope} files={res.ok ? res.data.files : []} timeZone={timeZone} />
    </Page>
  );
}
