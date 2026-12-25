// The governed backup actions: both owner-only (src/governance/actions.ts). Making the snapshot's bytes happens after the action (src/ops/backups-routes.ts),
// outside its transaction, so the action only records what was asked.
import { assertKnownKeys, WriteError } from "../admin/input.ts";
import type { Write } from "../content/executors.ts";
import type { Executors } from "../governance/run.ts";
import { parseSchedule, scheduleView, setSchedule, startSnapshot } from "./backups.ts";

export function backupExecutors(write: Write): Executors {
  return {
    "cm.backup.create": write(201, async (tx, org, p, _requestId, requester) => {
      assertKnownKeys(p, []);
      const snapshot = await startSnapshot(tx, org, "manual", requester.id);
      return { snapshot: { id: snapshot.id, status: snapshot.status, trigger: snapshot.trigger } };
    }),
    "cm.backup.schedule_set": write(200, async (tx, org, p) => {
      const body = p.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new WriteError(400, "body must be an object");
      return { schedule: scheduleView(await setSchedule(tx, org, parseSchedule(body as Record<string, unknown>))) };
    }),
  };
}
