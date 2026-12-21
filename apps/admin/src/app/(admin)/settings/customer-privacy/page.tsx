import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { NotAvailableRow, SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { Badge } from "../../../../components/ui/badge.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { PolicyListResponse } from "../../../../lib/settings-types.ts";

export const metadata: Metadata = { title: "Customer privacy" };
export const dynamic = "force-dynamic";

export default async function CustomerPrivacyPage() {
  const gate = await settingsSession("Customer privacy");
  if (gate.denied) return gate.denied;
  const result = await engineOrgFetch<PolicyListResponse>(gate.session, "/policies");
  const published = result.ok && result.data.policies.some((policy) => policy.type === "PRIVACY_POLICY" && policy.bodyHtml.trim() !== "");

  return (
    <SettingsFrame title="Customer privacy">
      <SectionCard title="Privacy settings">
        {result.ok ? (
          <SummaryList>
            <SummaryRow
              label="Privacy policy"
              value="Tell customers what personal data you collect and how you use it"
              aside={<Badge variant={published ? "success" : "neutral"}>{published ? "Published" : "No policy set"}</Badge>}
              href="/settings/policies#policy-privacy_policy"
            />
            <SummaryRow
              label="Customer data requests"
              value="Open a customer and find Privacy requests. Only an owner can record a request or redact personal data."
              href="/customers"
            />
            <NotAvailableRow label="Cookie banner" reason="Ask customers for consent to cookies and tracking" />
            <NotAvailableRow label="Data sharing opt-out page" reason="Let customers opt out of the sale or sharing of their data" />
          </SummaryList>
        ) : (
          <LoadError what="Privacy settings" />
        )}
      </SectionCard>
      <SectionCard title="Marketing settings">
        <SummaryList>
          <NotAvailableRow label="Email marketing in checkout" reason="Show a checkbox for customers to sign up for email marketing at checkout" />
        </SummaryList>
      </SectionCard>
    </SettingsFrame>
  );
}
