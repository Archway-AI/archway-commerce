import type { Metadata } from "next";
import { settingsSession } from "../../../../components/settings-gate.tsx";
import { ShippingAndDelivery } from "./shipping-page.tsx";

export const metadata: Metadata = { title: "Shipping and delivery" };
export const dynamic = "force-dynamic";

/** /settings/shipping and the menu link /settings?section=shipping render the same page. */
export default async function ShippingPage() {
  const gate = await settingsSession("Shipping and delivery");
  if (gate.denied) return gate.denied;
  return <ShippingAndDelivery session={gate.session} />;
}
