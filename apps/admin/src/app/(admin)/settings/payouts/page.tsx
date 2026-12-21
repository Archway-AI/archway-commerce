import { settingsSession } from "../../../../components/settings-gate.tsx";
import { NotAvailableRow, SummaryList } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";

export const metadata = { title: "Payouts" };

export default async function PayoutsPage() {
  const gate = await settingsSession(metadata.title, { ownerOnly: true });
  if (gate.denied) return gate.denied;
  return (
    <SettingsFrame title={metadata.title}>
      <SectionCard title="Next payout">
        <SummaryList>
          <NotAvailableRow label="Payout method and next payout" reason="Your organization’s partner payout method, amount and payout date" />
        </SummaryList>
      </SectionCard>
    </SettingsFrame>
  );
}
