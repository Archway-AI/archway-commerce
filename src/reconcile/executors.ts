// The Payments check's dismissal as a governed write (src/governance/executors.ts spreads this into buildExecutors). The run itself needs Stripe and is built there.
import { uuid } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { dismissFinding } from "./dismiss.ts";

export const reconcileExecutors = (write: Write): Executors => ({
  "cm.reconcile.dismiss": write(200, (tx, org, p: Params) => dismissFinding(tx, org, uuid(p.findingId, "findingId"), p.by as { id: string; display: string }, p.reason as string, new Date())),
});
