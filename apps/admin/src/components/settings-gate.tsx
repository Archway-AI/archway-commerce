import Link from "next/link";
import { SettingsFrame } from "./settings-screen.tsx";
import { roleLabel } from "../lib/nav.ts";
import { requireServerSession } from "../lib/principal.ts";
import type { SessionData } from "../lib/session.ts";

/** Settings screens are for people. An agent credential gets a plain notice instead of the screen. Returns the session, or the notice to render. */
export async function settingsSession(title: string, { ownerOnly = false } = {}): Promise<{ session: SessionData; denied?: undefined } | { session?: undefined; denied: React.ReactElement }> {
  const session = await requireServerSession();
  if (session.principal.role === "agent") {
    return { denied: <SettingsGateNotice title={title} /> };
  }
  if (ownerOnly && session.principal.role !== "owner") {
    const { name, role, orgName } = session.principal;
    return {
      denied: (
        <SettingsFrame title={title}>
          <div role="alert" data-testid="owner-access-denied" className="space-y-2 rounded-[var(--radius-md)] border border-warning/40 bg-warning-soft p-4 text-sm text-fg">
            <p className="font-medium">Owner access required.</p>
            <p className="text-xs text-muted">
              Signed in as {name} ({roleLabel(role)}) for {orgName}. Only a store owner can view or manage {title.toLowerCase()} for this store.
            </p>
            <div>
              <Link href="/settings/general" className="text-xs font-medium text-fg underline underline-offset-4">
                Return to General settings
              </Link>
            </div>
          </div>
        </SettingsFrame>
      ),
    };
  }
  return { session };
}

/** The notice an agent credential gets instead of a settings page. */
export function SettingsGateNotice({ title }: { title: string }) {
  return (
    <SettingsFrame title={title}>
      <div role="alert" className="banner banner-warn">Agent credentials cannot open store settings. Sign in with an owner or staff key.</div>
    </SettingsFrame>
  );
}

export function LoadError({ what }: { what: string }) {
  return <div role="alert" className="banner banner-err">{what} could not be loaded. Reload the page, or try again in a moment.</div>;
}
