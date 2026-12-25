import type { Principal } from "./session.ts";

const CHANNEL = "archway-admin-session";

/**
 * What must be the same for two tabs to show the same admin: the store, the person and the role. Not the key, because every sign-in through Console makes a
 * new one, and a tab of the same person in the same store keeps what they are typing.
 */
export const tabSession = ({ orgId, via, id, name, role }: Pick<Principal, "orgId" | "via" | "id" | "name" | "role">): string =>
  JSON.stringify([orgId, via ? name : id, role]);

/** Tells the other open tabs which session this one shows, and calls `onOther` when a tab names a different one. */
export function shareSession(session: string, onOther: () => void): () => void {
  if (typeof BroadcastChannel === "undefined") return () => {};
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (event: MessageEvent<unknown>) => {
    if (typeof event.data === "string" && event.data !== session) onOther();
  };
  channel.postMessage(session);
  return () => channel.close();
}
