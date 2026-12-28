import { PoliciesForm } from "../policies/policies-form.tsx";
import type { PolicyListResponse } from "../../../../lib/settings-types.ts";
import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { ReturnPolicyResponse } from "../../../../lib/engine-types.ts";
import { ReturnPolicyForm } from "../return-policy-form.tsx";

export const metadata: Metadata = { title: "Return rules · Settings" };
export const dynamic = "force-dynamic";

export default async function ReturnRulesPage({ searchParams }: { searchParams: Promise<{ policy?: string }> }) {
  const gate = await settingsSession("Return rules");
  if (gate.denied) return gate.denied;
  const { session } = gate;
  const [res, policies] = await Promise.all([engineOrgFetch<ReturnPolicyResponse>(session, "/return-policy"), engineOrgFetch<PolicyListResponse>(session, "/policies")]);
  return (
    <SettingsFrame title="Returns and policies">
        {res.ok
          ? <ReturnPolicyForm key={res.data.returnPolicy.version} initialPolicy={res.data.returnPolicy} currency={session.principal.currency} />
          : <LoadError what="The return rules" />}
      {policies.ok ? <PoliciesForm policies={policies.data} combined selected={(await searchParams).policy} /> : <LoadError what="Written policies" />}
    </SettingsFrame>
  );
}
