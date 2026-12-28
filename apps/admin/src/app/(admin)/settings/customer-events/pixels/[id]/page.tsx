import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../../lib/engine.ts";
import type { CustomPixelsResponse } from "../../../../../../lib/settings-types.ts";
import { PixelForm } from "./pixel-form.tsx";

export const metadata: Metadata = { title: "Custom pixel" };
export const dynamic = "force-dynamic";

// Settings > Customer events > a custom pixel. Owner-only, as the engine's cm.pixel.* actions are: a staff person sees the list and no editor.
// The engine checks every field (src/pixels/custom.ts) and names the one it refuses; this page only edits them.
export default async function CustomPixelPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const gate = await settingsSession("Custom pixel", { ownerOnly: true });
  if (gate.denied) return gate.denied;
  const back = { href: "/settings/customer-events", label: "Events and pixels" };
  const res = await engineOrgFetch<CustomPixelsResponse>(gate.session, "/custom-pixels");
  if (!res.ok) return <SettingsFrame title="Custom pixel" back={back}><LoadError what="Custom pixels" /></SettingsFrame>;
  if (id === "new") {
    return (
      <SettingsFrame title="Add custom pixel" back={back}>
        <PixelForm pixel={null} hasGtm={res.data.pixels.some((p) => p.kind === "gtm")} />
      </SettingsFrame>
    );
  }
  const pixel = res.data.pixels.find((p) => p.id === id);
  if (!pixel) return <SettingsFrame title="Custom pixel" back={back}><div role="alert" className="banner banner-err">This pixel does not exist. It may have been deleted.</div></SettingsFrame>;
  return (
    <SettingsFrame title={pixel.name} back={back}>
      <PixelForm pixel={pixel} hasGtm={res.data.pixels.some((p) => p.kind === "gtm")} />
    </SettingsFrame>
  );
}
