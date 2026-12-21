// What the fulfillment services card reads, on the server. A failed read is a plain result, so the rest of Shipping and delivery still renders.
// Each record is reduced to the card's allowlisted view here, before it crosses to the client: the raw callback URL (which may carry a token) never does.
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { SessionData } from "../../../../lib/session.ts";
import { toServiceView, type FulfillmentServicesResponse, type FulfillmentServiceView } from "./fulfillment-services-model.ts";

export async function loadFulfillmentServices(session: SessionData): Promise<{ ok: true; data: FulfillmentServiceView[] } | { ok: false; status: number }> {
  const res = await engineOrgFetch<FulfillmentServicesResponse>(session, "/fulfillment-services");
  if (!res.ok || !Array.isArray(res.data?.fulfillmentServices)) return { ok: false, status: res.ok ? 502 : res.status };
  return { ok: true, data: res.data.fulfillmentServices.map(toServiceView) };
}
