import { Disclosure } from "@archwayai/ui/ui";
import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SettingsTabs } from "../../../../components/settings-tabs.tsx";
import { CUSTOMER_NOTIFICATION_GROUPS } from "./customer/groups.ts";
import type { NotificationsListResponse } from "../../../../lib/engine-types.ts";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { FeaturedTemplates, featuredHandles } from "./featured.tsx";
import { Pill, SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { SettingsPageView } from "../../../../lib/settings-types.ts";
import { recipientCount } from "./recipients.ts";
import { SenderForm } from "./sender-form.tsx";

export const metadata: Metadata = { title: "Notifications" };
export const dynamic = "force-dynamic";

function customerSection(title: string, handle: string) {
  if (handle === "shipping_confirmation" || ["Shipping updated", "Local pickup", "Local delivery"].includes(title)) return "Shipping";
  if (["Order processing", "Order exceptions", "Payments", "Returns and cancellations"].includes(title)) return "Orders";
  return "Accounts and checkout";
}

const customerGroups = ["Orders", "Shipping", "Accounts and checkout"].map(title => ({
  title,
  rows: CUSTOMER_NOTIFICATION_GROUPS.flatMap(group =>
    group.rows.filter(row => !featuredHandles.has(row.handle) && customerSection(group.title, row.handle) === title)),
}));

export default async function NotificationsPage() {
  const gate = await settingsSession("Notifications");
  if (gate.denied) return gate.denied;
  // Notifications displays sender settings that the registry assigns to General.
  const [res, details, templates] = await Promise.all([
    engineOrgFetch<SettingsPageView>(gate.session, "/settings-pages/general"),
    engineOrgFetch<{ shop: { staffNotificationAddresses?: string[] } }>(gate.session, "/shop/details"),
    engineOrgFetch<NotificationsListResponse>(gate.session, "/notifications"),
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
      <SettingsTabs group="notifications" active="/settings/notifications" />
      {!templates.ok && <LoadError what="Template status" />}
      <FeaturedTemplates templates={templates.ok ? templates.data.notifications : []} showMissing />
      {templates.ok && templates.data.notifications.some(t => t.recentOpsNotice) && <p role="status" className="text-sm text-warning">Some emails used the default template during delivery. Check the flagged email templates.</p>}
      <Disclosure className="text-sm" summary="More">
      <div className="space-y-5 pt-3">
      {customerGroups.map(group => <SectionCard key={group.title} title={group.title}>
        <SummaryList>{group.rows.map(row => {
          const template = templates.ok && templates.data.notifications.find(t => t.handle === row.handle);
          return <SummaryRow key={row.handle} label={row.name}
            value={row.topic ? row.when : row.when + ". Not sent automatically yet"}
            aside={!template || template.enabled == null ? "—" :
              <span className="flex items-center gap-2">{template.customized && <span className="rounded bg-surface-strong px-2 py-1 text-xs">Customized</span>}<Pill tone={template.enabled ? "success" : "neutral"}>{template.enabled ? "On" : "Off"}</Pill></span>}
            href={`/settings/notifications/${row.handle}`} />;
        })}</SummaryList>
      </SectionCard>)}
      <SectionCard title="Message destinations">
        <SummaryList>
          <SummaryRow label="Email templates" value="Edit the wording of customer and staff emails, preview them with sample orders and send a test" href="/settings/notifications/templates" />
          <SummaryRow label="Customer notifications" value="Emails sent to customers about their orders, shipping, returns and gift cards" href="/settings/notifications/customer" />
          <SummaryRow label="Staff notifications" value={staff ? recipientCount(staff.length) : "Emails sent to your team about new orders"} href="/settings/notifications/staff" />
          <SummaryRow label="Webhooks" value="Send JSON notifications about store events to a URL" href="/settings/notifications/webhooks" />
        </SummaryList>
      </SectionCard>
      </div>
      </Disclosure>
    </SettingsFrame>
  );
}
