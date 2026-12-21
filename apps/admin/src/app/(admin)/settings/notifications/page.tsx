import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { SettingsPageView } from "../../../../lib/settings-types.ts";
import { recipientCount } from "./recipients.ts";
import { SenderForm } from "./sender-form.tsx";

export const metadata: Metadata = { title: "Notifications" };
export const dynamic = "force-dynamic";

export default async function NotificationsPage() {
  const gate = await settingsSession("Notifications");
  if (gate.denied) return gate.denied;
  // Notifications displays sender settings that the registry assigns to General.
  const [res, details] = await Promise.all([
    engineOrgFetch<SettingsPageView>(gate.session, "/settings-pages/general"),
    engineOrgFetch<{ shop: { staffNotificationAddresses?: string[] } }>(gate.session, "/shop/details"),
  ]);
  const own = res.ok ? res.data.settings : null;
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  const staff = details.ok ? details.data.shop.staffNotificationAddresses ?? [] : null;
  return (
    <SettingsFrame title="Notifications">
      {own ? (
        <SenderForm sender={{ senderName: text(own["email.senderName"]), senderAddress: text(own["email.senderAddress"]) }} />
      ) : (
        <LoadError what="The sender email" />
      )}
      <SectionCard>
        <SummaryList>
          <SummaryRow label="Email templates" value="Edit the wording of customer and staff emails, preview them with sample orders and send a test" href="/settings/notifications/templates" />
          <SummaryRow label="Customer notifications" value="Emails sent to customers about their orders, shipping, returns and gift cards" href="/settings/notifications/customer" />
          <SummaryRow label="Staff notifications" value={staff ? recipientCount(staff.length) : "Emails sent to your team about new orders"} href="/settings/notifications/staff" />
          <SummaryRow label="Webhooks" value="Send JSON notifications about store events to a URL" href="/settings/notifications/webhooks" />
        </SummaryList>
      </SectionCard>
    </SettingsFrame>
  );
}
