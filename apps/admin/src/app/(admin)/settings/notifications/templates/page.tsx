import type { Metadata } from "next";
import { SettingsTabs } from "../../../../../components/settings-tabs.tsx";
import { SenderForm } from "../sender-form.tsx";
import type { SettingsPageView } from "../../../../../lib/settings-types.ts";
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

  const [res, sender] = await Promise.all([
    engineOrgFetch<NotificationsListResponse>(session, "/notifications"),
    engineOrgFetch<SettingsPageView>(session, "/settings-pages/general"),
  ]);

  return (
    <SettingsFrame title="Notifications">
      {sender.ok ? <SenderForm sender={{
        senderName: sender.data.settings["email.senderName"] ?? "",
        senderAddress: sender.data.settings["email.senderAddress"] ?? "",
      }} /> : <p role="alert">The sender email could not be loaded.</p>}
      <SettingsTabs group="notifications" active="/settings/notifications" />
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
