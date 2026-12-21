import type { Metadata } from "next";
import { SettingsGateNotice } from "../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { requireServerSession } from "../../../../lib/principal.ts";
import type { PolicyListResponse } from "../../../../lib/settings-types.ts";
import { PoliciesForm } from "./policies-form.tsx";

export const metadata: Metadata = { title: "Policies" };
export const dynamic = "force-dynamic";

export default async function PoliciesPage() {
  const session = await requireServerSession();
  if (session.principal.role === "agent") return <SettingsGateNotice title="Policies" />;
  const res = await engineOrgFetch<PolicyListResponse>(session, "/policies");
  return (
    <SettingsFrame title="Policies">
      {res.ok ? (
        <PoliciesForm policies={res.data} />
      ) : (
        <div role="alert" className="banner banner-err">We could not load your policies. {res.error}</div>
      )}
    </SettingsFrame>
  );
}
