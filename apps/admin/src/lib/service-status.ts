import { LIST_LIMIT, type BulkOperation } from "./bulk-operations.ts";
import type { SalesChannel } from "./channels.ts";

export type Connection = { problem: string | null; provider?: string };
export type Destination = { status: string; failed7d: number };
type Services = {
  email?: Connection | undefined;
  media?: Connection | undefined;
  events?: Destination[] | undefined;
  channels?: Pick<SalesChannel, "enabled">[] | undefined;
  runs?: Pick<BulkOperation, "status">[] | undefined;
};

const unknown = { label: "Not known" };
const connected = { label: "Connected", tone: "success" as const };
const failure = (label: string) => ({ label, tone: "danger" as const });

function connection(value?: Connection) {
  if (value?.problem) return failure(value.problem);
  if (value?.problem !== null) return unknown;
  return value.provider === "log" ? { label: "Log only" } : connected;
}

function deliveries(events?: Destination[]) {
  if (!events?.length || events.some(d => !Number.isInteger(d.failed7d) || d.failed7d < 0)) return unknown;
  const failed = events.reduce((total, d) => total + d.failed7d, 0);
  if (failed) return failure(`${failed} event${failed === 1 ? "" : "s"} failed in the last 7 days`);
  return events.some(d => d.status === "connected") ? connected : { label: "Not connected" };
}

function bulk(runs: Services["runs"]) {
  if (!runs) return unknown;
  const failed = runs.filter(r => r.status === "failed").length;
  const running = runs.filter(r => ["created", "running", "canceling"].includes(r.status)).length;
  const scope = runs.length === LIST_LIMIT ? ` (latest ${LIST_LIMIT})` : "";
  const active = running ? `${running} running` : "None running";
  return failed ? failure(`${failed} failed · ${active}${scope}`) : { label: active + scope };
}

export function serviceStatus({ email, media, events, channels, runs }: Services) {
  const count = channels?.filter(c => c.enabled).length;
  return {
    email: connection(email),
    media: connection(media),
    events: deliveries(events),
    channels: count === undefined ? unknown : { label: `${count} channel${count === 1 ? "" : "s"}` },
    runs: bulk(runs),
  };
}
