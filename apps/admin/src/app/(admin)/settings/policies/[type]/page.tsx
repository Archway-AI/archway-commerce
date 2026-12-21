import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { SettingsGateNotice } from "../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import type { PolicyListResponse } from "../../../../../lib/settings-types.ts";
import { WRITTEN_POLICIES, policyFromSlug } from "../policy-labels.ts";
import { PolicyEditor } from "./policy-editor.tsx";

export const metadata: Metadata = { title: "Edit policy" };
export const dynamic = "force-dynamic";

export default async function PolicyDetailPage({ params }: { params: Promise<{ type: string }> }) {
  const { type: rawType } = await params;
  const type = policyFromSlug(rawType);
  if (!type) notFound();
  const meta = WRITTEN_POLICIES.find((p) => p.type === type)!;

  const session = await requireServerSession();
  if (session.principal.role === "agent") return <SettingsGateNotice title={meta.title} />;

  const res = await engineOrgFetch<PolicyListResponse>(session, "/policies");
  const existing = res.ok ? res.data.policies.find((p) => p.type === type) : undefined;

  return (
    <SettingsFrame title={meta.title} subtitle={meta.help} back={{ label: "Policies", href: "/settings/policies" }}>
      {res.ok ? (
        <PolicyEditor
          type={type}
          title={meta.title}
          initialBody={existing?.bodyHtml ?? ""}
          handle={existing?.handle ?? null}
        />
      ) : (
        <div role="alert" className="banner banner-err">We could not load this policy. {res.error}</div>
      )}
    </SettingsFrame>
  );
}
