import { settingsSession } from "../../../../components/settings-gate.tsx";
import { NotAvailableRow, SummaryList } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";

export const metadata = { title: "Partner billing" };

export default async function PartnerBillingPage() {
  const gate = await settingsSession(metadata.title, { ownerOnly: true });
  if (gate.denied) return gate.denied;
  return (
    <SettingsFrame title={metadata.title}>
      <SectionCard title="Partner expenses">
        <SummaryList>
          <NotAvailableRow label="Partner fees and advertising charges" reason="Bills for partner fees and advertising charges" />
        </SummaryList>
      </SectionCard>
    </SettingsFrame>
  );
}
