import type { Metadata } from "next";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { EmptyState } from "../../../../../components/ui.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { NotificationsListResponse } from "../../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { NotificationsList } from "../notifications-list.tsx";

export const metadata: Metadata = { title: "Email templates · Settings" };
export const dynamic = "force-dynamic";

export default async function NotificationTemplatesPage() {
  const session = await requireServerSession();

  if (session.principal.role === "agent") {
    return (
      <SettingsFrame title="Email templates" subtitle="Notification settings are restricted to owners and staff.">
        <div role="alert" className="banner banner-warn">
          Agent credentials cannot access notification settings. Sign in with an owner or staff key.
        </div>
      </SettingsFrame>
    );
  }

  const res = await engineOrgFetch<NotificationsListResponse>(session, "/notifications");

  return (
    <SettingsFrame title="Email templates" back={{ href: "/settings/notifications", label: "Notifications" }} subtitle={`Manage email notifications sent to customers and staff for ${session.principal.orgName}.`}>
      {!res.ok ? (
        <EmptyState
          title="Notifications could not be loaded"
          description={res.error || "Check your connection and reload the page."}
        />
      ) : (
        <NotificationsList notifications={res.data.notifications} />
      )}
    </SettingsFrame>
  );
}
