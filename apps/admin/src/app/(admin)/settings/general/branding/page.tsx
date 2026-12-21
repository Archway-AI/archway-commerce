import type { Metadata } from "next";
import { LoadError, settingsSession } from "../../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { ShopDetailsResponse } from "../../../../../lib/settings-types.ts";
import { BrandForm } from "./brand-form.tsx";

export const metadata: Metadata = { title: "Brand" };
export const dynamic = "force-dynamic";

export default async function BrandPage() {
  const gate = await settingsSession("Brand");
  if (gate.denied) return gate.denied;
  const shop = await engineOrgFetch<ShopDetailsResponse>(gate.session, "/shop");
  return (
    <SettingsFrame title="Brand" back={{ label: "General", href: "/settings/general" }}>
      {shop.ok ? <BrandForm brand={shop.data.brand ?? { slogan: null, shortDescription: null }} /> : <LoadError what="The brand" />}
    </SettingsFrame>
  );
}
