import type { ReactNode } from "react";
import { AdminShell } from "../../components/admin-shell.tsx";
import { HeldScope } from "../../components/held-scope.tsx";
import { consoleSwitcherUrl } from "../../lib/console-login.ts";
import { engineOrgFetch } from "../../lib/engine.ts";
import type { ApprovalsListResponse, OrderListResponse } from "../../lib/engine-types.ts";
import { commandsForRole, navForRole, roleLabel } from "../../lib/nav.ts";
import { storeSwitcherAction } from "../../lib/shell-state.ts";
import { requireServerSession } from "../../lib/principal.ts";

export const dynamic = "force-dynamic";

export default async function AdminGroupLayout({ children }: { children: ReactNode }) {
  const session = await requireServerSession();
  const { principal } = session;

  const [ordersRes, approvalsRes] = await Promise.all([
    engineOrgFetch<OrderListResponse>(session, "/orders?status=open&fulfillment_status=unfulfilled&limit=50"),
    engineOrgFetch<ApprovalsListResponse>(session, "/approvals?status=pending"),
  ]);

  const openOrdersCount = ordersRes.ok ? ordersRes.data.orders.length : undefined;
  const pendingApprovalsCount = approvalsRes.ok ? approvalsRes.data.approvals.length : 0;

  return (
    <AdminShell
      hasSettings={principal.role !== "agent"}
      principal={{
        name: principal.name,
        email: `${roleLabel(principal.role)} · ${principal.orgName}`,
      }}
      orgs={[
        {
          id: principal.orgId,
          name: principal.orgName,
          roleLabel: roleLabel(principal.role),
          href: "/",
          active: true,
        },
      ]}
      orgSwitcher={{ add: storeSwitcherAction(principal.role, principal.via, consoleSwitcherUrl()) }}
      nav={navForRole(principal.role, principal.scopes)}
      commands={commandsForRole(principal.role)}
      signOutAction="/api/auth/sign-out"
      openOrdersCount={openOrdersCount}
      pendingApprovalsCount={pendingApprovalsCount}
    >
      {/* Before any screen reads a hold: the holds of an unknown outcome belong to this person in this shop (lib/held-request.ts). */}
      <HeldScope scope={`${principal.orgId}:${principal.id}`} />
      {children}
    </AdminShell>
  );
}
