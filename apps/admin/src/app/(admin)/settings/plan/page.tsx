import { settingsSession } from "../../../../components/settings-gate.tsx";
import { NotAvailableRow, SummaryList } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";

export const metadata = { title: "Plan" };

export default async function PlanPage() {
  const gate = await settingsSession(metadata.title, { ownerOnly: true });
  if (gate.denied) return gate.denied;
  return (
    <SettingsFrame title={metadata.title}>
      <SectionCard title="Plan details">
        <SummaryList>
          <NotAvailableRow label="Plan" reason="Your store’s subscription plan, price and billing term" />
        </SummaryList>
      </SectionCard>
    </SettingsFrame>
  );
}
