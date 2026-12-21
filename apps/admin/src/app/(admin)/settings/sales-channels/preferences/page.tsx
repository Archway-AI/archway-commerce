import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { SettingsPageView } from "../../../../../lib/settings-types.ts";
import { PreferencesForm } from "./preferences-form.tsx";

export const metadata: Metadata = { title: "Online Store preferences" };
export const dynamic = "force-dynamic";

export default async function PreferencesPage() {
  const gate = await settingsSession("Preferences");
  if (gate.denied) return gate.denied;
  const result = await engineOrgFetch<SettingsPageView>(gate.session, "/settings-pages/sales-channels");
  return (
    <SettingsFrame title="Preferences" back={{ label: "Online Store", href: "/settings/sales-channels" }}>
      {result.ok ? <PreferencesForm settings={result.data.settings} /> : <LoadError what="Online Store preferences" />}
    </SettingsFrame>
  );
}
