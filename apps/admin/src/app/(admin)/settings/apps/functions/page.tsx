import type { Metadata } from "next";
import Link from "next/link";
import { LoadError, settingsSession } from "../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { BUTTON_SECONDARY } from "../../../../../components/page.tsx";
import { appHref } from "../../../../../lib/apps.ts";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { AppsListResponse } from "../../../../../lib/engine-types.ts";
import { FunctionsManager } from "./functions-manager.tsx";
import type { AppLinkSummary, FunctionsListResponse } from "./functions-model.ts";

export const metadata: Metadata = { title: "Functions" };
export const dynamic = "force-dynamic";

const BACK = { href: "/settings/apps", label: "Apps" };

export default async function FunctionsPage() {
  const gate = await settingsSession("Functions");
  if (gate.denied) return gate.denied;

  const { session } = gate;
  const canWrite = session.principal.role === "owner" || session.principal.role === "staff";

  const [functionsRes, appsRes] = await Promise.all([
    engineOrgFetch<FunctionsListResponse>(session, "/functions"),
    engineOrgFetch<AppsListResponse>(session, "/apps"),
  ]);

  const appLinks: Record<string, AppLinkSummary> = {};
  if (appsRes.ok && Array.isArray(appsRes.data?.apps)) {
    for (const app of appsRes.data.apps) {
      appLinks[app.id] = { title: app.title, href: appHref(app) };
    }
  }

  return (
    <SettingsFrame
      title="Functions"
      subtitle="Review, enable, disable, and inspect recent execution runs for sandboxed Wasm functions."
      back={BACK}
      actions={
        session.principal.role === "owner" ? (
          <Link href="/settings/apps/install" className={BUTTON_SECONDARY}>
            Install from GitHub
          </Link>
        ) : undefined
      }
    >
      {functionsRes.ok && Array.isArray(functionsRes.data?.functions) ? (
        <FunctionsManager
          functions={functionsRes.data.functions}
          appLinks={appLinks}
          canWrite={canWrite}
          timeZone={session.principal.timezone}
        />
      ) : (
        <LoadError what="Installed functions" />
      )}
    </SettingsFrame>
  );
}
