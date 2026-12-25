import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { normalizePrivacySettings } from "../../../../lib/privacy-settings.ts";
import type { PolicyListResponse, PrivacySettingsResponse } from "../../../../lib/settings-types.ts";
import { PrivacySettingsClient } from "./privacy-settings-client.tsx";

export const metadata: Metadata = { title: "Customer privacy" };
export const dynamic = "force-dynamic";

export default async function CustomerPrivacyPage() {
  const gate = await settingsSession("Customer privacy");
  if (gate.denied) return gate.denied;
  const [policyRes, privacyRes] = await Promise.all([
    engineOrgFetch<PolicyListResponse>(gate.session, "/policies"),
    engineOrgFetch<PrivacySettingsResponse>(gate.session, "/privacy-settings"),
  ]);

  if (!policyRes.ok || !privacyRes.ok) {
    return (
      <SettingsFrame title="Customer privacy">
        <SectionCard title="Privacy settings">
          <LoadError what="Privacy settings" />
        </SectionCard>
      </SettingsFrame>
    );
  }

  const published = policyRes.data.policies.some(
    (policy) => policy.type === "PRIVACY_POLICY" && policy.bodyHtml.trim() !== "",
  );
  const initial = normalizePrivacySettings(privacyRes.data);

  return (
    <SettingsFrame title="Customer privacy">
      <PrivacySettingsClient
        initial={initial}
        policyPublished={published}
        readOnly={gate.session.principal.role === "agent"}
      />
    </SettingsFrame>
  );
}
