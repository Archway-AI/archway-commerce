import type { KeyRecord } from "./engine-types.ts";

export type SplitAccessRecords = {
  people: KeyRecord[];
  agents: KeyRecord[];
  activePeople: KeyRecord[];
  activeAgents: KeyRecord[];
  ownerCount: number;
  staffCount: number;
};

/** Splits store credentials into human staff/owners vs programmatic agent/API keys. */
export function splitAccessRecords(records: readonly KeyRecord[]): SplitAccessRecords {
  const people: KeyRecord[] = [];
  const agents: KeyRecord[] = [];
  for (const r of records) {
    if (r.kind === "person") people.push(r);
    else agents.push(r);
  }
  const activePeople = people.filter((r) => r.status === "active");
  const activeAgents = agents.filter((r) => r.status === "active");
  const ownerCount = activePeople.filter((r) => r.role === "owner").length;
  const staffCount = activePeople.filter((r) => r.role === "staff").length;
  return { people, agents, activePeople, activeAgents, ownerCount, staffCount };
}

// The engine can return the same prefix for every credential in a store.
export function keyDescription(key: KeyRecord): string {
  const created = key.createdAt.slice(0, 19).replace("T", " ");
  return (key.keyPrefix ? key.keyPrefix + " · " : "") + "Created " + created + (created.includes(" ") ? " UTC" : "");
}
