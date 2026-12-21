import type { Metadata } from "next";
import Link from "next/link";
import { settingsSession } from "../../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { CUSTOMER_NOTIFICATION_GROUPS } from "./groups.ts";

export const metadata: Metadata = { title: "Customer notifications" };

export default async function CustomerNotificationsPage() {
  const gate = await settingsSession("Customer notifications");
  if (gate.denied) return gate.denied;
  return (
    <SettingsFrame title="Customer notifications" back={{ href: "/settings/notifications", label: "Notifications" }}>
      <p className="text-xs text-muted">Open <Link className="underline underline-offset-4" href="/settings/notifications/templates">Email templates</Link> to preview emails, edit subjects and check which notifications are enabled.</p>
      {CUSTOMER_NOTIFICATION_GROUPS.map((g) => (
        <SectionCard key={g.title} title={g.title}>
          <SummaryList label={g.title}>
            {g.rows.map((r) => (
              <SummaryRow
                key={r.handle}
                label={r.name}
                value={r.topic ? r.when : `${r.when}. Not sent automatically yet`}
                href={`/settings/notifications/${r.handle}`}
              />
            ))}
          </SummaryList>
        </SectionCard>
      ))}
    </SettingsFrame>
  );
}
