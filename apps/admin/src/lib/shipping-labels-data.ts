// What the shipping label cards read, on the server. Each label is reduced to the allowlisted LabelView here, before it crosses to the client:
// provider references, the shipment's rate pair and the provider's last error never reach the page.
import { engineOrgFetch } from "./engine.ts";
import type { SessionData } from "./session.ts";
import {
  toLabelViews,
  toPackageOption,
  type LabelView,
  type PackageOption,
  type PackageRecord,
  type ShippingLabelsResponse,
} from "./shipping-labels.ts";

export type ShippingLabelsData = { labels: LabelView[]; providerConfigured: boolean; provider: string | null; packages: PackageOption[] };

export async function loadShippingLabels(session: SessionData, orderId: string): Promise<{ ok: true; data: ShippingLabelsData } | { ok: false; status: number }> {
  const [labelsRes, packagesRes] = await Promise.all([
    engineOrgFetch<ShippingLabelsResponse>(session, `/orders/${encodeURIComponent(orderId)}/shipping-labels`),
    engineOrgFetch<{ packages: PackageRecord[] }>(session, "/packages"),
  ]);
  if (!labelsRes.ok || !Array.isArray(labelsRes.data?.labels)) return { ok: false, status: labelsRes.ok ? 502 : labelsRes.status };
  // Saved packages only fill the purchase form's choices: without them the form still offers the order's own packing and custom sizes.
  const packages = packagesRes.ok && Array.isArray(packagesRes.data?.packages) ? packagesRes.data.packages.map(toPackageOption) : [];
  return {
    ok: true,
    data: {
      labels: toLabelViews(labelsRes.data.labels),
      providerConfigured: labelsRes.data.providerConfigured === true,
      provider: typeof labelsRes.data.provider === "string" ? labelsRes.data.provider : null,
      packages,
    },
  };
}
