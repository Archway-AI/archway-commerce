"use client";

import { Dialog, DialogContent, DialogTitle, DialogFooter, SidePanel } from "@archwayai/ui/ui";
import { LeaveGuard } from "@/components/save-bar.tsx";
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

  const [open, setOpen] = useState(false);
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
    if (busy) return;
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
        setMenuItemTitle("Shop All");
        setMenuItemType("CATALOG");
        setMenuItemUrl("https://shop.example.com/collections/all");
        setMenuTitle("");
        setMenuHandle("");
        setFeedback({ kind: "ok", message: "Menu created." });
        router.refresh();
      }
    } catch {
      setFeedback({ kind: "error", message: "Creation unconfirmed. Check the list before trying again." });
    } finally {
      setBusy(false);
    }
  }

  async function submitRedirect(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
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
    } catch {
      setFeedback({ kind: "error", message: "Creation unconfirmed. Check the list before trying again." });
    } finally {
      setBusy(false);
    }
  }

  const menu = tab === "menus";
  const dirty = menu ? !!(menuTitle || menuHandle || menuItemTitle !== "Shop All" || menuItemType !== "CATALOG" || menuItemUrl !== "https://shop.example.com/collections/all") : !!(redirPath || redirTarget);
  const title = menu ? "Create menu" : "New redirect";
  return <>
    <Button disabled={open} onClick={() => setOpen(true)}>{title}</Button>
    <LeaveGuard dirty={dirty} />
    {open && menu && <Dialog open onOpenChange={next => { if (!busy) setOpen(next); }}>
      <DialogContent className="max-w-[30rem]">
        <DialogTitle>New menu</DialogTitle>
        <p className="mt-2 mb-3 text-sm text-muted">Name the menu and set its web address. Links appear wherever the theme uses this address.</p>
      <form id="content-create" onSubmit={submitMenu} className="space-y-3">
        <GovernedFeedback feedback={feedback} />
        <div className="grid gap-3 ">
          <div>
            <label htmlFor="menu-title" className="mb-1 block text-[13px] font-medium text-fg">
              Title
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
            <label htmlFor="menu-handle" className="mb-1 block text-[13px] font-medium text-fg">
              Web address
            </label>
            <input
              id="menu-handle"
              type="text"
              required
              value={menuHandle}
              onChange={(e) => setMenuHandle(e.target.value)}
              placeholder="footer-nav"
              className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-3 py-1.5 text-sm text-fg"
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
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
              id="menu-item-type" className="h-9 text-sm font-normal"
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
      </form>
        <DialogFooter>
          <Button variant="secondary" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>
          <Button form="content-create" type="submit" disabled={busy} data-archway-action="cm.menu.create">{busy ? "Creating…" : "Create menu"}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>}
    {open && !menu && <SidePanel title={title} onClose={() => { if (!busy) setOpen(false); }}
      footer={<Button form="content-create" type="submit" disabled={busy} data-archway-action="cm.redirect.create">
        {busy ? "Creating…" : "Create redirect"}
      </Button>}>

      <p className="mb-4 text-sm">Once applied, visitors to the old address are sent to the destination.</p>
      <form id="content-create" onSubmit={submitRedirect} className="space-y-3">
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
    </form>
    </SidePanel>}
  </>;
}

export function DeleteRedirectButton({ id, version, path, target }: { id: string; version: number; path?: string; target?: string }) {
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
        title="Delete redirect" description={`Delete ${path || "this redirect"}${target ? " → " + target : ""}? When applied, visitors stop being forwarded. You cannot undo this.`}
        confirmLabel="Delete redirect" danger busy={action.busy} onConfirm={() => void remove()}
      />}
      {action.feedback && <div className="mt-1 text-left"><GovernedFeedback feedback={action.feedback} /></div>}
    </div>
  );
}
