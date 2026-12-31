import type { Metadata } from "next";
import { settingsSession } from "../../../components/settings-gate.tsx";
import { engineOrgFetch } from "../../../lib/engine.ts";
import type { KeyListResponse } from "../../../lib/engine-types.ts";
import type { SettingsPageView } from "../../../lib/settings-types.ts";
import { KeyManager } from "./key-manager.tsx";

export const metadata: Metadata = { title: "API and agent keys" };
export const dynamic = "force-dynamic";

type ApiAccessStatus = { endpoints: { adminApi: string | null } };

export default async function KeysPage() {
  const gate = await settingsSession("API and agent keys", { ownerOnly: true });
  if (gate.denied) return gate.denied;
  const { session } = gate;
  const [keysRes, apiAccessRes] = await Promise.all([
    engineOrgFetch<KeyListResponse>(session, "/keys?first=100"),
    engineOrgFetch<SettingsPageView<ApiAccessStatus>>(session, "/settings-pages/api-access"),
  ]);
  const keys = keysRes.ok ? keysRes.data.keys : [];
  const { principal } = session;
  const adminApi = apiAccessRes.ok ? apiAccessRes.data.status.endpoints.adminApi : null;
  return (
    <KeyManager
      keys={keys}
      error={keysRes.ok ? undefined : keysRes.error}
      currentPrincipalId={keys.find((k) => k.id === principal.id)?.principalId ?? principal.id}
      orgId={principal.orgId}
      apiUrl={adminApi ? adminApi.replace(/\/admin\/v1\/?$/, "") : null}
    />
  );
}
