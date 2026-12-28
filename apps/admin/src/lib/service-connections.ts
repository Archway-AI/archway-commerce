import { engineOrgFetch } from "./engine.ts";
import type { SessionData } from "./session.ts";
import type { Connection, Destination } from "./service-status.ts";

/** Only pass connection health to store settings. Provider configuration stays on the platform pages. */
export async function readServiceConnections(session: SessionData) {
  const [email, media, events] = await Promise.all([
    engineOrgFetch<{ status: Connection }>(session, "/settings-pages/email"),
    engineOrgFetch<{ status: Connection }>(session, "/settings-pages/media"),
    engineOrgFetch<{ status: { destinations: Destination[] } }>(session, "/settings-pages/server-events"),
  ]);
  return {
    email: email.ok ? email.data.status : undefined,
    media: media.ok ? media.data.status : undefined,
    events: events.ok ? events.data.status?.destinations : undefined,
  };
}
