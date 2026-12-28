import { cache } from "react";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { SessionData } from "../../../../lib/session.ts";
import type { PaymentsView } from "../../../../lib/settings-types.ts";

// The page and its connection panel must agree on the current account and mode.
export const readPayments = cache((session: SessionData) => engineOrgFetch<PaymentsView>(session, "/payments"));
