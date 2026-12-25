import type { Metadata } from "next";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { ReadOnlyNotice } from "../apps-header.tsx";
import { GithubInstallFlow } from "./github-install-flow.tsx";

export const metadata: Metadata = { title: "Install from GitHub" };
export const dynamic = "force-dynamic";

const BACK = { href: "/settings/apps", label: "Apps" };

export default async function InstallFromGithubPage() {
  const session = await requireServerSession();
  if (session.principal.role === "agent") {
    return (
      <SettingsFrame title="Install from GitHub" back={BACK}>
        <div role="alert" className="banner banner-warn">
          Agent credentials cannot install apps. Sign in with an owner key.
        </div>
      </SettingsFrame>
    );
  }
  const owner = session.principal.role === "owner";

  return (
    <SettingsFrame title="Install from GitHub" back={BACK}>
      {!owner ? (
        <ReadOnlyNotice what="installing apps from GitHub" />
      ) : (
        <GithubInstallFlow />
      )}
    </SettingsFrame>
  );
}
