import type { ConsoleFrame } from "@archwayai/console-kit/frame";
import { useEffect, useState } from "react";

/** Console's answer, why there is none, or "none" when the person did not come in through Console. */
export type ConsoleFrameState = ConsoleFrame | "loading" | "unavailable" | "none";

/** Console sends paths in Console. The menu needs whole addresses. */
function withConsoleAddress(frame: ConsoleFrame, consoleUrl: string): ConsoleFrame {
  const at = (path: string) => consoleUrl + path;
  const { home, stores, attention, people, orgSettings, mySettings } = frame.links;
  return {
    ...frame,
    links: {
      home: at(home),
      stores: at(stores),
      attention: at(attention),
      people: people === null ? null : at(people),
      orgSettings: orgSettings === null ? null : at(orgSettings),
      mySettings: at(mySettings),
    },
  };
}

async function loadConsoleFrame(signal: AbortSignal): Promise<ConsoleFrame | "unavailable"> {
  try {
    const response = await fetch("/api/console/frame", { headers: { accept: "application/json" }, signal });
    const { frame, consoleUrl } = (await response.json()) as { frame?: ConsoleFrame | null; consoleUrl?: string | null };
    return response.ok && frame && consoleUrl ? withConsoleAddress(frame, consoleUrl) : "unavailable";
  } catch {
    return "unavailable";
  }
}

/**
 * Asked once per Console session for the menu, after the page is drawn, so no page waits for Console.
 * Keyed by `<orgId>:<keyId>` (null for non-Console sessions), so changing store, organization, or sign-in drops the old answer at once.
 */
export function useConsoleFrame(sessionKey: string | null): ConsoleFrameState {
  const [read, setRead] = useState<{ key: string; state: ConsoleFrame | "unavailable" } | null>(null);
  useEffect(() => {
    if (!sessionKey) return;
    const controller = new AbortController();
    // The server gives Console two seconds. Also bound the trip to the server and the response body.
    const deadline = setTimeout(() => controller.abort(), 5_000);
    let current = true;
    void loadConsoleFrame(controller.signal).then((next) => {
      clearTimeout(deadline);
      if (current) setRead({ key: sessionKey, state: next });
    });
    return () => {
      current = false;
      clearTimeout(deadline);
      controller.abort();
    };
  }, [sessionKey]);
  if (!sessionKey) return "none";
  return read?.key === sessionKey ? read.state : "loading";
}
