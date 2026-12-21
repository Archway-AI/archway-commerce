import type { Metadata } from "next";
import { engineOrgFetch } from "../../../../../../lib/engine.ts";
import type { ScopesResponse } from "../../../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../../../lib/principal.ts";
import { AppForm } from "../../app-form.tsx";
import { SettingsFrame } from "../../../../../../components/settings-screen.tsx";

export const metadata: Metadata = { title: "Create an app" };
export const dynamic = "force-dynamic";

const BACK = { href: "/settings/apps/develop", label: "Develop apps" };

export default async function NewAppPage() {
  const session = await requireServerSession();
  const { role, orgName } = session.principal;

  if (role !== "owner") {
    return (
      <SettingsFrame title="Create an app" back={BACK}>
        <div role="alert" className="banner banner-warn">
          Only an owner can create an app. Ask an owner of this store to create it.
        </div>
      </SettingsFrame>
    );
  }

  const scopesRes = await engineOrgFetch<ScopesResponse>(session, "/scopes");
  const scopes = scopesRes.ok ? scopesRes.data.scopes : [];

  return (
    <SettingsFrame title="Create an app" back={BACK}>
      {!scopesRes.ok && (
        <div role="alert" className="banner banner-err">
          The list of access options could not be loaded. Reload the page to try again.
        </div>
      )}
      <AppForm mode="create" scopes={scopes} defaultDeveloper={orgName} />
    </SettingsFrame>
  );
}
