import { settingsSession, LoadError } from "../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { splitAccessRecords } from "../../../../lib/access-directory.ts";
import type { KeyListResponse } from "../../../../lib/engine-types.ts";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import { PersonAccess } from "./person-access.tsx";

export default async function PersonPage({ params }: { params: Promise<{ id: string }> }) {
  const gate = await settingsSession("People and access", { ownerOnly: true });
  if (gate.denied) return gate.denied;
  const { id } = await params;
  const result = await engineOrgFetch<KeyListResponse>(gate.session, "/keys?first=100");
  const { people, ownerCount } = splitAccessRecords(result.ok ? result.data.keys : []);
  const person = people.find(p => p.id === id);
  const current = gate.session.principal.id;
  const self = person && (current === id || current === person.principalId ||
    people.find(p => p.id === current)?.principalId === person.principalId);
  const protectedReason = !person || person.status !== "active" ? "Access is inactive." :
    self ? "You cannot remove or edit your own access." :
    person.role === "owner" && ownerCount <= 1 ? "The last owner must keep access." : "";
  const back = { label: "People and access", href: "/users" };
  if (!person) return <SettingsFrame title="Person" back={back}>
    {!result.ok ? <LoadError what="Access" /> : <p role="alert">This person was not found among the first 100 credentials.</p>}
  </SettingsFrame>;
  return <PersonAccess key={person.id} person={person} storeName={gate.session.principal.orgName} protectedReason={protectedReason} />;
}
