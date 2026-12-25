// A Governance whose every call binds the org it is given (org-scope.ts): the request row, its receipts and its outbox lines are tenant rows,
// so under the production role they are read and written only for that org. On a login that bypasses row-level security nothing changes.
import { boundTo, withOrg } from "../db/org-scope.ts";
import type { Governance } from "./port.ts";

export function orgBound(gov: Governance): Governance {
  const deliverOutcomes = gov.deliverOutcomes;
  return {
    mode: gov.mode,
    preview: (action, params, actor) => withOrg(actor.orgId, () => gov.preview(action, params, actor)),
    submit: (input) => withOrg(input.actor.orgId, () => gov.submit(input)),
    decide: (orgId, requestId, approver, verdict, note) => withOrg(orgId, () => gov.decide(orgId, requestId, approver, verdict, note)),
    report: (orgId, requestId, outcome) => withOrg(orgId, () => gov.report(orgId, requestId, outcome)),
    get: (orgId, requestId) => withOrg(orgId, () => gov.get(orgId, requestId)),
    list: (orgId, status) => withOrg(orgId, () => gov.list(orgId, status)),
    ...(gov.count ? { count: (orgId: string, status?: Parameters<Governance["list"]>[1]) => withOrg(orgId, () => gov.count!(orgId, status)) } : {}),
    ...(deliverOutcomes ? { deliverOutcomes: (opts?: { orgId?: string; limit?: number }) => boundTo(opts?.orgId, () => deliverOutcomes.call(gov, opts)) } : {}),
  };
}
