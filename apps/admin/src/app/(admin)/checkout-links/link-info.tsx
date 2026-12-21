import { PlainBadge } from "../../../components/badges.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import { STATUS_LABEL, type LinkStatus } from "../../../lib/checkout-links.ts";
import type { SessionData } from "../../../lib/session.ts";
import type { DomainAddresses } from "../../../lib/settings-types.ts";

const TONE = { active: "success", paused: "warning", expired: "neutral", exhausted: "critical" } as const;

export function LinkStatusBadge({ status }: { status: LinkStatus }) {
  return <PlainBadge label={STATUS_LABEL[status]} tone={TONE[status]} />;
}

/** The host a shopper opens /buy/<slug> on: the primary domain, else the shop domain, else none (the URL is then the path alone). */
export async function storefrontHost(session: SessionData): Promise<string | null> {
  const res = await engineOrgFetch<DomainAddresses>(session, "/domains?view=summary");
  return res.ok ? (res.data.primary ?? res.data.shopDomain ?? null) : null;
}
