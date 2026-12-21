import Link from "next/link";
import type { CustomerRecord } from "../../../../lib/customer-form-helpers.ts";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { SessionData } from "../../../../lib/session.ts";

type Answer = CustomerRecord | { id: string; redacted: true };

const link =
  "rounded-[var(--radius-sm)] border border-line-strong bg-surface px-3 py-1.5 text-xs font-medium text-fg hover:bg-hover";

/** The customer's name as the heading shows it, or null when the record cannot be read. */
export async function loadCustomer(session: SessionData, id: string): Promise<{ customer: CustomerRecord | null; redacted: boolean }> {
  const res = await engineOrgFetch<Answer>(session, `/customers/${encodeURIComponent(id)}`);
  if (!res.ok) return { customer: null, redacted: false };
  if ("redacted" in res.data) return { customer: null, redacted: true };
  return { customer: res.data, redacted: false };
}

export function customerName(c: CustomerRecord) {
  return [c.firstName, c.lastName].filter(Boolean).join(" ") || c.email;
}

/** Edit and Merge buttons for the page header. */
export function CustomerHeaderActions({ id }: { id: string }) {
  return (
    <div className="flex flex-wrap gap-2">
      <Link href={`/customers/${encodeURIComponent(id)}/edit`} className={link}>Edit</Link>
      <Link href={`/customers/merge?one=${encodeURIComponent(id)}`} className={link}>Merge</Link>
      <Link href="/customers" className={link}>Back to customers</Link>
    </div>
  );
}
