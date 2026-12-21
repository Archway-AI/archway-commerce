import { settingsSession } from "../../../../components/settings-gate.tsx";
import { NotAvailableRow, SummaryList } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";

export const metadata = { title: "Billing" };

export default async function BillingPage() {
  const gate = await settingsSession(metadata.title, { ownerOnly: true });
  if (gate.denied) return gate.denied;
  return (
    <SettingsFrame title={metadata.title}>
      <SectionCard title="Current billing cycle">
        <SummaryList>
          <NotAvailableRow label="Current bill and past bills" reason="Your organization’s bills, next bill date and billing history" />
        </SummaryList>
      </SectionCard>
    </SettingsFrame>
  );
}
