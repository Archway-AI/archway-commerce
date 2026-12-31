import type { Metadata } from "next";
import { settingsSession } from "../../../components/settings-gate.tsx";
import { consoleUrl } from "../../../lib/console-login.ts";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { KeyListResponse } from "../../../lib/engine-types.ts";
import { StaffManager } from "./staff-manager.tsx";

export const metadata: Metadata = { title: "Users and permissions" };
export const dynamic = "force-dynamic";

export default async function UsersPage() {
  const gate = await settingsSession("Users and permissions", { ownerOnly: true });
  if (gate.denied) return gate.denied;
  const { session } = gate;
  const keysRes = await engineOrgFetch<KeyListResponse>(session, "/keys?first=100");
  const keys = keysRes.ok ? keysRes.data.keys : [];
  const { principal } = session;
  return (
    <StaffManager
      records={keys}
      partial={keysRes.ok && !!keysRes.data.pageInfo?.hasNextPage}
      error={keysRes.ok ? undefined : keysRes.error}
      currentPrincipalId={keys.find((k) => k.id === principal.id)?.principalId ?? principal.id}
      currentUserName={principal.name}
      currentUserRole={principal.role}
      storeName={principal.orgName}
      consoleUrl={principal.via === "console" ? consoleUrl() : undefined}
    />
  );
}
