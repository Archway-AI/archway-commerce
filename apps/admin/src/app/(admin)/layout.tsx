import type { ReactNode } from "react";
import { AdminShell } from "../../components/admin-shell.tsx";
import { HeldScope } from "../../components/held-scope.tsx";
import { SessionTabs } from "../../components/session-tabs.tsx";
import { consoleSwitcherUrl } from "../../lib/console-login.ts";
import { engineOrgFetch } from "../../lib/engine.ts";
import type { ApprovalsListResponse, OrderPeriodSummaryResponse } from "../../lib/engine-types.ts";
import { commandsForRole, navForRole } from "../../lib/nav.ts";
import { storeSwitcherAction } from "../../lib/shell-state.ts";
import { requireServerSession } from "../../lib/principal.ts";
import { tabSession } from "../../lib/session-tabs.ts";

export const dynamic = "force-dynamic";

export default async function AdminGroupLayout({ children }: { children: ReactNode }) {
  const session = await requireServerSession();
  const { principal } = session;

  const [ordersRes, approvalsRes] = await Promise.all([
    engineOrgFetch<Pick<OrderPeriodSummaryResponse, "openUnfulfilledCount">>(session, "/orders/summary?fields=open_unfulfilled"),
    engineOrgFetch<{ count?: number; approvals?: ApprovalsListResponse["approvals"] }>(session, "/approvals/count?status=pending"),
  ]);

  const rawOpenOrdersCount = ordersRes.ok ? ordersRes.data.openUnfulfilledCount : undefined;
  const openOrdersCount = typeof rawOpenOrdersCount === "number" && rawOpenOrdersCount >= 0 ? rawOpenOrdersCount : undefined;
  const pendingApprovalsCount = approvalsRes.ok
    ? (typeof approvalsRes.data.count === "number" ? approvalsRes.data.count : approvalsRes.data.approvals?.length)
    : undefined;
  // Every Console sign-in mints a fresh key id, so `<orgId>:<id>` identifies the store, person, and sign-in.
  const scope = `${principal.orgId}:${principal.id}`;

  return (
    <AdminShell key={`${scope}:${principal.consoleStoreId ?? ""}`}
      hasSettings={principal.role !== "agent"}
      consoleSession={principal.via === "console" ? scope : null}
      consoleStoreId={principal.via === "console" ? principal.consoleStoreId : undefined}
      accountName={principal.name}
      accountEmail={principal.email}
      organizationName={principal.organizationName ?? principal.orgName}
      role={principal.role}
      storeName={principal.orgName}
      storeAction={storeSwitcherAction(principal.role, principal.via, consoleSwitcherUrl())}
      nav={navForRole(principal.role, principal.scopes)}
      commands={commandsForRole(principal.role)}
      signOutAction="/api/auth/sign-out"
      openOrdersCount={openOrdersCount}
      pendingApprovalsCount={pendingApprovalsCount}
    >
      {/* Before any screen reads a hold: the holds of an unknown outcome belong to this person in this shop (lib/held-request.ts). */}
      <HeldScope scope={scope} />
      <SessionTabs session={tabSession(principal)} />
      {children}
    </AdminShell>
  );
}
