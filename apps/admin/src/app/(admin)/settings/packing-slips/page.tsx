import type { Metadata } from "next";
import { settingsSession } from "../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { PackingSlipTemplateView } from "../../../../lib/fulfillment-types.ts";
import { PackingSlipEditor } from "./packing-slip-editor.tsx";
import {
  findPreviewOrderNumber,
  type PackingSlipOrderDetail,
  type PackingSlipOrderListPage,
} from "./preview-order.ts";

export const metadata: Metadata = { title: "Packing slips" };
export const dynamic = "force-dynamic";

export default async function PackingSlipSettingsPage() {
  const gate = await settingsSession("Packing slips");
  if (gate.denied) return gate.denied;
  const { session } = gate;
  const back = { label: "Shipping and delivery", href: "/settings?section=shipping" };
  const [templateRes, previewOrder] = await Promise.all([
    engineOrgFetch<{ template: PackingSlipTemplateView }>(session, "/packing-slip-template"),
    findPreviewOrderNumber(
      async (path) => {
        const res = await engineOrgFetch<PackingSlipOrderListPage>(session, path);
        return res.ok ? res.data : null;
      },
      async (orderNumber) => {
        const res = await engineOrgFetch<PackingSlipOrderDetail>(session, `/orders/${encodeURIComponent(String(orderNumber))}`);
        return res.ok ? res.data : null;
      },
    ),
  ]);
  return (
    <SettingsFrame title="Packing slips" subtitle="The template printed for each order and location. It uses Liquid, and every value is escaped for you." back={back}>
      {!templateRes.ok ? (
        <div role="alert" className="banner banner-err">
          Could not load the template: {templateRes.error}
        </div>
      ) : (
        <PackingSlipEditor template={templateRes.data.template} previewOrder={previewOrder} />
      )}
    </SettingsFrame>
  );
}
