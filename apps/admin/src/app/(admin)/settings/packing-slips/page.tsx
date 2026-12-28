import type { Metadata } from "next";
import { settingsSession } from "../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { PackingSlipTemplateView } from "../../../../lib/fulfillment-types.ts";
import { PackingSlipEditor } from "./packing-slip-editor.tsx";

export const metadata: Metadata = { title: "Packing slips" };
export const dynamic = "force-dynamic";

export default async function PackingSlipSettingsPage() {
  const gate = await settingsSession("Packing slips");
  if (gate.denied) return gate.denied;
  const { session } = gate;
  const back = { label: "Shipping and locations", href: "/settings?section=shipping" };
  const [templateRes, ordersRes] = await Promise.all([
    engineOrgFetch<{ template: PackingSlipTemplateView }>(session, "/packing-slip-template"),
    engineOrgFetch<{ orders: { number: number }[] }>(session, "/orders?limit=1"),
  ]);
  return (
    <SettingsFrame title="Packing slips" subtitle="The template printed for each order and location. It uses Liquid, and every value is escaped for you." back={back}>
      {!templateRes.ok ? (
        <div role="alert" className="banner banner-err">
          Could not load the template: {templateRes.error}
        </div>
      ) : (
        <PackingSlipEditor shopName={session.principal.orgName} template={templateRes.data.template} previewOrder={ordersRes.ok ? (ordersRes.data.orders[0]?.number ?? null) : null} />
      )}
    </SettingsFrame>
  );
}
