import { plainError } from "../../../../lib/apps.ts";
import { listPath, readBulkOperations, type BulkOperation } from "../../../../lib/bulk-operations.ts";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { SessionData } from "../../../../lib/session.ts";

/** The shop's bulk query and mutation runs, newest first. A failed read comes back as a plain sentence, not as a thrown error. */
export async function loadBulkOperations(session: SessionData): Promise<{ operations: BulkOperation[]; error: string | null }> {
  const res = await engineOrgFetch<unknown>(session, listPath);
  if (!res.ok) return { operations: [], error: plainError(res.status, res.error) };
  const operations = readBulkOperations(res.data);
  return operations ? { operations, error: null } : { operations: [], error: "The bulk operations could not be read." };
}
