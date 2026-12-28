"use client";

import { useId, useState, type FormEvent } from "react";
import { GovernedFeedback, callAdminApi } from "@/components/governed-notice.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Dialog, DialogClose, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog.tsx";
import { Input, Label } from "@/components/ui/input.tsx";
import { useGovernedAction } from "@/components/use-governed-action.ts";
import type { RedirectRecord } from "@/lib/engine-types.ts";

export function EditRedirect({ redirect }: { redirect: RedirectRecord }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button type="button" size="sm" variant="secondary">Edit</Button></DialogTrigger>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader><DialogTitle>Edit URL redirect</DialogTitle></DialogHeader>
        <EditForm redirect={redirect} onSaved={() => setOpen(false)} />
      </DialogContent>
    </Dialog>
  );
}

function EditForm({ redirect, onSaved }: { redirect: RedirectRecord; onSaved: () => void }) {
  const field = useId();
  const [base, setBase] = useState(redirect);
  const [path, setPath] = useState(redirect.path);
  const [target, setTarget] = useState(redirect.target);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const keyPrefix = `ui-redirect-edit-${redirect.id}`;
  const subject = "the redirect update";
  const action = useGovernedAction([{ keyPrefix, subject }]);
  const stale = action.feedback?.kind === "stale";
  const changed = path.trim() !== base.path || target.trim() !== base.target;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (stale || !changed) return;
    const body = {
      expectedVersion: base.version,
      ...(path.trim() !== base.path ? { path: path.trim() } : {}),
      ...(target.trim() !== base.target ? { target: target.trim() } : {}),
    };
    const result = await action.run({
      keyPrefix, subject, fingerprint: JSON.stringify(body), noun: "redirect", ok: "Redirect saved.",
      call: (idempotencyKey) => callAdminApi(`/redirects/${redirect.id}`, { method: "PATCH", body, idempotencyKey }),
    });
    if (result?.outcome.kind === "done") onSaved();
  }

  async function reviewCurrent() {
    setLoading(true);
    setLoadError("");
    try {
      const res = await callAdminApi<{ redirects: RedirectRecord[] }>(`/redirects?id=${encodeURIComponent(redirect.id)}&limit=1`);
      const saved = res.data?.redirects?.[0];
      if (!res.ok || !saved || saved.id !== redirect.id) {
        setLoadError(res.error ?? "This redirect was deleted. Your draft is still available here.");
        return;
      }
      if (path === base.path) setPath(saved.path);
      if (target === base.target) setTarget(saved.target);
      setBase(saved);
      action.setFeedback(null);
    } catch {
      setLoadError("Could not load the current redirect. Try again.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <form onSubmit={save}>
      <div className="space-y-3 p-4">
        {stale ? (
          <div role="alert" className="banner banner-warn">
            <p>This redirect changed since you opened it. Your edits are here.</p>
            <Button type="button" variant="secondary" size="sm" className="mt-2" disabled={loading} onClick={() => void reviewCurrent()}>
              {loading ? "Loading…" : "Review current redirect"}
            </Button>
            {loadError && <p className="mt-2">{loadError}</p>}
          </div>
        ) : <GovernedFeedback feedback={action.feedback} onStartOver={action.startOver} />}
        {base.version !== redirect.version && (
          <div className="rounded-[var(--radius-md)] border border-line bg-surface-strong p-2.5 text-xs">
            <p className="font-medium">Currently saved redirect</p>
            <p className="mt-1 break-all font-mono">{base.path} → {base.target}</p>
          </div>
        )}
        <div>
          <Label htmlFor={field + "-path"}>Redirect from</Label>
          <Input id={field + "-path"} required maxLength={2048} value={path} disabled={loading || action.busy} onChange={(e) => setPath(e.target.value)} />
        </div>
        <div>
          <Label htmlFor={field + "-target"}>Redirect to</Label>
          <Input id={field + "-target"} required maxLength={2048} value={target} disabled={loading || action.busy} onChange={(e) => setTarget(e.target.value)} />
        </div>
      </div>
      <p>When applied, visitors are forwarded to the new destination. Changing the source stops forwarding the previous address.</p>
      <DialogFooter>
        <DialogClose asChild><Button type="button" variant="secondary">Cancel</Button></DialogClose>
        <Button type="submit" data-archway-action="cm.redirect.update" disabled={stale || action.busy || !changed || action.feedback?.kind === "pending"}>
          {action.busy ? "Saving…" : "Save"}
        </Button>
      </DialogFooter>
    </form>
  );
}
