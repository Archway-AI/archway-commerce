"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { redactHeldBodies } from "../../lib/held-request.ts";

export function SignInForm({ signedOut = false, expiredMessage }: { signedOut?: boolean; expiredMessage?: string | undefined }) {
  const router = useRouter();
  const [rejected, setRejected] = useState(false);
  const [staffKey, setStaffKey] = useState("");
  const [orgId, setOrgId] = useState("");
  const [showOrgField, setShowOrgField] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const keyInput = useRef<HTMLInputElement>(null);
  const expiry = !staffKey.trim() && expiredMessage;
  const invalid = rejected || Boolean(expiry) || Boolean(error && !staffKey.trim());
  useEffect(() => {
    if (invalid && !submitting) keyInput.current?.focus();
  }, [invalid, submitting]);

  // Nobody is signed in on this page (a sign-out, an expired session, a first visit): what the tab still holds of an unknown request keeps its key and
  // loses its readable body, so the next person reads no amount or note, and the same person signing in again still finds the request.
  useEffect(() => { redactHeldBodies(); }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (rejected || expiry) return;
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
        setRejected(res.status === 401);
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

  if (signedOut) {
    return <a href="/sign-in" className="flex min-h-10 items-center justify-center rounded-[var(--radius-sm)] bg-primary text-[13px] font-medium text-on-primary">Sign in</a>;
  }

  return (
    <form method="post" onSubmit={handleSubmit} className="space-y-4" noValidate>
      <div className="space-y-1.5">
        <label htmlFor="staff-key" className="block text-[13px] font-medium text-fg">
          Staff sign-in key
        </label>
        <input
          ref={keyInput}
          id="staff-key"
          name="staffKey"
          aria-invalid={invalid || undefined}
          aria-describedby={error || expiry ? "key-error" : undefined}
          type="password"
          autoComplete="current-password"
          required
          value={staffKey}
          onChange={(e) => { setStaffKey(e.target.value); setRejected(false); setError(null); }}
          disabled={submitting}
          className="h-9 aria-invalid:border-danger aria-invalid:outline-danger w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 font-mono text-sm text-fg placeholder:text-dim focus:border-fg"
        />
        {(error || expiry) && <p id="key-error" role="alert" className="text-[13px] text-danger">{error || expiry}{rejected && " Ask the store owner for a new one."}</p>}
      </div>

      <p className="text-xs text-muted">Sessions last up to 12 hours.</p>
      <button
        type="submit" data-archway-action="auth.sign_in"
        disabled={submitting || rejected || Boolean(expiry)}
        className="w-full rounded-[var(--radius-sm)] bg-primary px-4 min-h-10 py-1 text-[13px] font-medium text-on-primary hover:bg-primary-hover disabled:border disabled:border-line disabled:bg-transparent disabled:text-muted"
      >
        {submitting ? "Verifying key…" : "Sign in"}
      </button>
      <div>
        <button
          type="button"
          aria-expanded={showOrgField}
          onClick={() => setShowOrgField((v) => !v)}
          className="text-xs font-medium text-muted underline underline-offset-4 hover:text-fg"
        >
          {showOrgField ? "Hide optional Org ID" : "Specify Org ID for a shared key"}
        </button>
      </div>

      {showOrgField && (
        <div className="space-y-1.5">
          <label htmlFor="org-id" className="block text-[13px] font-medium text-fg">
            Org ID <span className="font-normal text-muted">(optional for cmk_ keys)</span>
          </label>
          <input
            id="org-id"
            name="orgId"
            type="text"
            value={orgId}
            onChange={(e) => { setOrgId(e.target.value); setRejected(false); setError(null); }}
            placeholder="00000000-0000-0000-0000-000000000000"
            disabled={submitting}
            className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 font-mono text-sm text-fg placeholder:text-dim"
          />
        </div>
      )}

    </form>
  );
}
