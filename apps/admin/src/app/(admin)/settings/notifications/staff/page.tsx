import { SettingsTabs } from "../../../../../components/settings-tabs.tsx";
import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import { StaffNotifications } from "./staff-notifications.tsx";

export const metadata: Metadata = { title: "Staff notifications" };
export const dynamic = "force-dynamic";

export default async function StaffNotificationsPage() {
  const gate = await settingsSession("Staff notifications");
  if (gate.denied) return gate.denied;
  const res = await engineOrgFetch<{ shop: { staffNotificationAddresses?: string[]; staffNotificationDigest?: string } }>(gate.session, "/shop/details");
  return (
    <SettingsFrame title="Notifications">
      <SettingsTabs group="notifications" active="/settings/notifications/staff" />
      {res.ok ? <StaffNotifications recipients={res.data.shop.staffNotificationAddresses ?? []} digest={res.data.shop.staffNotificationDigest} /> : <LoadError what="Staff notifications" />}
    </SettingsFrame>
  );
}
