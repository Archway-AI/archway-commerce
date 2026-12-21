import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { ReturnPolicyResponse } from "../../../../lib/engine-types.ts";
import { ReturnPolicyForm } from "../return-policy-form.tsx";

export const metadata: Metadata = { title: "Return rules · Settings" };
export const dynamic = "force-dynamic";

export default async function ReturnRulesPage() {
  const gate = await settingsSession("Return rules");
  if (gate.denied) return gate.denied;
  const { session } = gate;
  const res = await engineOrgFetch<ReturnPolicyResponse>(session, "/return-policy");
  return (
    <SettingsFrame title="Return rules" back={{ href: "/returns", label: "Returns" }}>
      <SectionCard title="Return rules" description="Set your return window, final-sale exclusions, restocking fee, and return shipping options.">
        {res.ok
          ? <ReturnPolicyForm key={res.data.returnPolicy.version} initialPolicy={res.data.returnPolicy} currency={session.principal.currency} />
          : <LoadError what="The return rules" />}
      </SectionCard>
    </SettingsFrame>
  );
}
