"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { redactHeldBodies } from "../../lib/held-request.ts";

export function SignInForm({ secondary = false }: { secondary?: boolean }) {
  const router = useRouter();
  const [staffKey, setStaffKey] = useState("");
  const [orgId, setOrgId] = useState("");
  const [showOrgField, setShowOrgField] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // Nobody is signed in on this page (a sign-out, an expired session, a first visit): what the tab still holds of an unknown request keeps its key and
  // loses its readable body, so the next person reads no amount or note, and the same person signing in again still finds the request.
  useEffect(() => { redactHeldBodies(); }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const trimmed = staffKey.trim();
    if (!trimmed) {
      setError("Enter your staff key to sign in.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/sign-in", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key: trimmed,
          ...(orgId.trim() ? { orgId: orgId.trim() } : {}),
        }),
      });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        setError(data?.error ?? `Sign-in failed (${res.status}).`);
        return;
      }
      router.push("/");
      router.refresh();
    } catch {
      setError("Unable to reach the admin server. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form method="post" onSubmit={handleSubmit} className="space-y-4" noValidate>
      {error && (
        <div role="alert" className="banner banner-err">
          {error}
        </div>
      )}

      <div className="space-y-1.5">
        <label htmlFor="staff-key" className="block text-sm font-medium text-fg">
          Staff key
        </label>
        <input
          id="staff-key"
          name="staffKey"
          type="password"
          autoComplete="current-password"
          required
          value={staffKey}
          onChange={(e) => setStaffKey(e.target.value)}
          placeholder="cmk_…"
          disabled={submitting}
          className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 font-mono text-sm text-fg placeholder:text-dim focus:border-fg"
        />
        <p className="text-xs text-muted">
          Verified server-side against the Commerce engine and stored in an encrypted HttpOnly session cookie (12h).
        </p>
      </div>

      <div>
        <button
          type="button"
          onClick={() => setShowOrgField((v) => !v)}
          className="text-xs font-medium text-muted underline underline-offset-4 hover:text-fg"
        >
          {showOrgField ? "Hide optional Org ID" : "Using a shared admin token? Specify Org ID"}
        </button>
      </div>

      {showOrgField && (
        <div className="space-y-1.5">
          <label htmlFor="org-id" className="block text-sm font-medium text-fg">
            Org ID <span className="font-normal text-muted">(optional for cmk_ keys)</span>
          </label>
          <input
            id="org-id"
            name="orgId"
            type="text"
            value={orgId}
            onChange={(e) => setOrgId(e.target.value)}
            placeholder="00000000-0000-0000-0000-000000000000"
            disabled={submitting}
            className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 font-mono text-sm text-fg placeholder:text-dim"
          />
        </div>
      )}

      <button
        type="submit" data-archway-action="auth.sign_in"
        disabled={submitting}
        className={
          secondary
            ? "w-full rounded-[var(--radius-sm)] border border-line-strong bg-surface px-4 min-h-8 py-1 text-sm font-medium text-fg transition-colors hover:bg-hover disabled:opacity-60"
            : "w-full rounded-[var(--radius-sm)] bg-primary px-4 min-h-8 py-1 text-sm font-medium text-on-primary transition-colors hover:bg-primary-hover disabled:opacity-60"
        }
      >
        {submitting ? "Verifying key…" : "Sign in"}
      </button>
    </form>
  );
}
