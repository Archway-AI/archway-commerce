import type { Metadata } from "next";
import { settingsSession } from "../../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../../components/settings-screen.tsx";
import { MetaobjectDefinitionForm } from "../../metaobject-definition-form.tsx";

export const metadata: Metadata = { title: "Add metaobject definition" };
export const dynamic = "force-dynamic";

export default async function NewMetaobjectDefinitionPage() {
  const gate = await settingsSession("Add metaobject definition");
  if (gate.denied) return gate.denied;
  return (
    <SettingsFrame title="Add definition" back={{ href: "/settings/custom-data", label: "Metafields and metaobjects" }}>
      <MetaobjectDefinitionForm />
    </SettingsFrame>
  );
}
