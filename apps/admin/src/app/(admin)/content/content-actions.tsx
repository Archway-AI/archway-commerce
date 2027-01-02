"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { GovernedFeedback, callAdminApi, type ActionFeedback } from "../../../components/governed-notice.tsx";
import { Button } from "../../../components/ui/button.tsx";
import { ConfirmDialog } from "../../../components/ui/dialog.tsx";
import { SimpleSelect } from "../../../components/ui/select.tsx";
import { useGovernedAction } from "../../../components/use-governed-action.ts";

export function ContentWriteForms({ tab }: { tab: "menus" | "redirects" }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);

  // Menu fields
  const [menuTitle, setMenuTitle] = useState("");
  const [menuHandle, setMenuHandle] = useState("");
  const [menuItemTitle, setMenuItemTitle] = useState("Shop All");
  const [menuItemType, setMenuItemType] = useState<"CATALOG" | "FRONTPAGE" | "COLLECTIONS" | "SEARCH" | "HTTP">("CATALOG");
  const [menuItemUrl, setMenuItemUrl] = useState("https://shop.example.com/collections/all");

  // Redirect fields
  const [redirPath, setRedirPath] = useState("");
  const [redirTarget, setRedirTarget] = useState("");

  async function submitMenu(e: FormEvent) {
    e.preventDefault();
    setFeedback(null);
    setBusy(true);
    try {
      const res = await callAdminApi("/menus", {
        method: "POST",
        body: {
          title: menuTitle.trim(),
          handle: menuHandle.trim().toLowerCase(),
          items: [
            {
              title: menuItemTitle.trim() || "Shop All",
              type: menuItemType,
              ...(menuItemType === "HTTP" ? { url: menuItemUrl.trim() } : {}),
            },
          ],
        },
      });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Failed to create menu." });
      else {
        setMenuTitle("");
        setMenuHandle("");
        setFeedback({ kind: "ok", message: "Menu created." });
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  async function submitRedirect(e: FormEvent) {
    e.preventDefault();
    setFeedback(null);
    setBusy(true);
    try {
      const res = await callAdminApi("/redirects", {
        method: "POST",
        body: {
          path: redirPath.trim(),
          target: redirTarget.trim(),
        },
      });
      if (res.pending) setFeedback({ kind: "pending", ...res.pending });
      else if (!res.ok) setFeedback({ kind: "error", message: res.error ?? "Failed to create redirect." });
      else {
        setRedirPath("");
        setRedirTarget("");
        setFeedback({ kind: "ok", message: "Redirect created." });
        router.refresh();
      }
    } finally {
      setBusy(false);
    }
  }

  if (tab === "menus") {
    return (
      <form onSubmit={submitMenu} className="space-y-3">
        <GovernedFeedback feedback={feedback} />
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label htmlFor="menu-title" className="mb-1 block text-xs font-medium text-fg">
              Menu title
            </label>
            <input
              id="menu-title"
              type="text"
              required
              value={menuTitle}
              onChange={(e) => setMenuTitle(e.target.value)}
              placeholder="Footer navigation"
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
            />
          </div>
          <div>
            <label htmlFor="menu-handle" className="mb-1 block text-xs font-medium text-fg">
              Handle
            </label>
            <input
              id="menu-handle"
              type="text"
              required
              value={menuHandle}
              onChange={(e) => setMenuHandle(e.target.value)}
              placeholder="footer-nav"
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 font-mono text-sm text-fg"
            />
          </div>
          <div>
            <label htmlFor="menu-item-title" className="mb-1 block text-[13px] font-medium text-fg">
              First link label
            </label>
            <input
              id="menu-item-title"
              type="text"
              value={menuItemTitle}
              onChange={(e) => setMenuItemTitle(e.target.value)}
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
            />
          </div>
          <div>
            <label htmlFor="menu-item-type" className="mb-1 block text-[13px] font-medium text-fg">
              First link type
            </label>
            <SimpleSelect
              id="menu-item-type"
              ariaLabel="First link type"
              value={menuItemType}
              onValueChange={(v) => setMenuItemType(v as "CATALOG" | "FRONTPAGE" | "COLLECTIONS" | "SEARCH" | "HTTP")}
              options={[
                { value: "CATALOG", label: "Catalog" },
                { value: "FRONTPAGE", label: "Frontpage" },
                { value: "COLLECTIONS", label: "Collections" },
                { value: "SEARCH", label: "Search" },
                { value: "HTTP", label: "External URL (HTTP)" },
              ]}
            />
          </div>
          {menuItemType === "HTTP" && (
            <div className="sm:col-span-2 lg:col-span-4">
              <label htmlFor="menu-item-url" className="mb-1 block text-[13px] font-medium text-fg">
                External URL (must be absolute http/https)
              </label>
              <input
                id="menu-item-url"
                type="url"
                required
                value={menuItemUrl}
                onChange={(e) => setMenuItemUrl(e.target.value)}
                className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 font-mono text-sm text-fg"
              />
            </div>
          )}
        </div>
        <button
          type="submit" data-archway-action="cm.menu.create"
          disabled={busy}
          className="rounded-[var(--radius-sm)] bg-primary px-3.5 min-h-8 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
        >
          {busy ? "Creating…" : "Create menu"}
        </button>
      </form>
    );
  }

  return (
    <form onSubmit={submitRedirect} className="space-y-3">
      <GovernedFeedback feedback={feedback} />
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label htmlFor="redir-path" className="mb-1 block text-xs font-medium text-fg">
            From path
          </label>
          <input
            id="redir-path"
            type="text"
            required
            value={redirPath}
            onChange={(e) => setRedirPath(e.target.value)}
            placeholder="/old-promo"
            className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 font-mono text-sm text-fg"
          />
        </div>
        <div>
          <label htmlFor="redir-target" className="mb-1 block text-xs font-medium text-fg">
            Target path or URL
          </label>
          <input
            id="redir-target"
            type="text"
            required
            value={redirTarget}
            onChange={(e) => setRedirTarget(e.target.value)}
            placeholder="/collections/sale"
            className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 font-mono text-sm text-fg"
          />
        </div>
      </div>
      <button
        type="submit" data-archway-action="cm.redirect.create"
        disabled={busy}
        className="rounded-[var(--radius-sm)] bg-primary px-3.5 min-h-8 py-1 text-xs font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50"
      >
        {busy ? "Creating…" : "Create redirect"}
      </button>
    </form>
  );
}


export function DeleteRedirectButton({ id, version, path }: { id: string; version: number; path?: string }) {
  const [confirmedVersion, setConfirmedVersion] = useState<number | null>(null);
  const action = useGovernedAction();
  async function remove() {
    if (confirmedVersion === null) return;
    await action.run({
      keyPrefix: `ui-redirect-delete-${id}`, fingerprint: String(confirmedVersion),
      subject: "the redirect deletion", noun: "redirect", ok: "Redirect deleted.",
      call: (idempotencyKey) => callAdminApi(`/redirects/${id}?expectedVersion=${confirmedVersion}`, { method: "DELETE", idempotencyKey }),
    });
    setConfirmedVersion(null);
  }
  return (
    <div>
      <Button type="button" variant="destructive-outline" size="sm" data-archway-action="cm.redirect.delete"
        disabled={action.busy || action.feedback?.kind === "pending"} onClick={() => setConfirmedVersion(version)}>Delete</Button>
      {confirmedVersion !== null && <ConfirmDialog
        open onOpenChange={(open) => { if (!open && !action.busy) setConfirmedVersion(null); }}
        title="Delete redirect" description={`Delete ${path || "this redirect"}? You cannot undo this.`}
        confirmLabel="Delete redirect" danger busy={action.busy} onConfirm={() => void remove()}
      />}
      {action.feedback && <div className="mt-1 text-left"><GovernedFeedback feedback={action.feedback} /></div>}
    </div>
  );
}
