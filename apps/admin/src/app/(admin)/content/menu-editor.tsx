"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { callAdminApi, GovernedFeedback, type ActionFeedback } from "@/components/governed-notice.tsx";
import { Page } from "@/components/page.tsx";
import { SaveBar } from "@/components/save-bar.tsx";
import { Card } from "@/components/ui.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmDialog } from "@/components/ui/dialog.tsx";
import { Input, Label } from "@/components/ui/input.tsx";
import { menuDraft, menuPayload, type MenuDetail, type MenuDraftItem } from "@/lib/menu.ts";
import { menuLinkNeedsResource } from "./menu-link-fields.tsx";
import { MenuTree } from "./menu-tree.tsx";

const listPath = "/content/menus";

function brokenLink(items: MenuDraftItem[]): MenuDraftItem | undefined {
  for (const item of items) {
    if (menuLinkNeedsResource(item.type) && !item.resourceId) return item;
    const child = brokenLink(item.items);
    if (child) return child;
  }
}

export function MenuEditor({ initial }: { initial: MenuDetail }) {
  const router = useRouter();
  const [saved, setSaved] = useState(() => menuDraft(initial));
  const [draft, setDraft] = useState(saved);
  const [version, setVersion] = useState(initial.version);
  const [editingItem, setEditingItem] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const details = useRef<HTMLFormElement>(null);
  const dirty = editingItem || JSON.stringify(draft) !== JSON.stringify(saved);

  useEffect(() => {
    if (!dirty) return;
    const navigation = (window as Window & { navigation?: EventTarget }).navigation;
    function guardTraversal(event: Event) {
      const nav = event as Event & { navigationType: string; destination: { sameDocument: boolean } };
      if (nav.navigationType === "traverse" && nav.destination.sameDocument && nav.cancelable &&
        !window.confirm("Leave this page? Changes you made are not saved.")) nav.preventDefault();
    }
    navigation?.addEventListener("navigate", guardTraversal);
    return () => navigation?.removeEventListener("navigate", guardTraversal);
  }, [dirty]);

  async function submit(method: "PATCH" | "DELETE") {
    if (busy) return;
    const payload = menuPayload(draft, version);
    if (method === "PATCH") {
      if (editingItem || !details.current?.reportValidity()) return;
      if (!payload.title || !payload.handle) {
        setFeedback({ kind: "error", message: "Enter a title and handle for this menu." });
        return;
      }
      const broken = brokenLink(draft.items);
      if (broken) {
        setFeedback({ kind: "error", message: `Choose a new link for “${broken.title}” or remove it before saving.` });
        return;
      }
    }
    setFeedback(null);
    setBusy(true);
    try {
      const result = await callAdminApi<{ version: number }>(`/menus/${initial.id}`, {
        method, body: method === "DELETE" ? { expectedVersion: version } : payload,
      });
      if (result.pending) setFeedback({ kind: "pending", ...result.pending });
      else if (!result.ok) setFeedback({ kind: "error", message: result.error ?? "The engine refused this change." });
      else if (method === "DELETE") {
        setSaved(draft);
        router.replace(listPath);
        router.refresh();
      } else if (result.data) {
        const updated = { ...draft, title: payload.title, handle: payload.handle };
        setVersion(result.data.version);
        setSaved(updated);
        setDraft(updated);
        setFeedback({ kind: "ok", message: "Changes saved." });
        router.refresh();
      }
    } catch {
      setFeedback({ kind: "unknown", message: "The engine did not confirm the change. Reload to check the saved menu." });
    } finally {
      setBusy(false);
      setConfirmDelete(false);
    }
  }

  return <Page title={saved.title} breadcrumb={[{ label: "Menus", href: listPath }]} primary={
    <Button type="button" variant="destructive-outline" size="sm" disabled={busy}
      data-archway-action="cm.menu.delete" onClick={() => setConfirmDelete(true)}>Delete menu</Button>
  }>
    <SaveBar dirty={dirty} saving={busy} action="cm.menu.update" onSave={() => void submit("PATCH")}
      onDiscard={() => { setDraft(saved); setFeedback(null); }} />
    <div className="space-y-4">
      <GovernedFeedback feedback={feedback} />
      <Card title="Menu details">
        <form ref={details} onSubmit={event => { event.preventDefault(); if (dirty) void submit("PATCH"); }}
          className="grid gap-4 sm:grid-cols-2">
          <div><Label htmlFor="menu-title">Title</Label><Input id="menu-title" required maxLength={255}
            disabled={busy} value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} /></div>
          <div><Label htmlFor="menu-handle">Handle</Label><Input id="menu-handle" required maxLength={255}
            disabled={busy} value={draft.handle} onChange={event => setDraft({ ...draft, handle: event.target.value })} /></div>
        </form>
      </Card>
      <MenuTree items={draft.items} disabled={busy} onEditingChange={setEditingItem}
        onChange={items => setDraft(current => ({ ...current, items }))} />
    </div>
    <ConfirmDialog open={confirmDelete} onOpenChange={setConfirmDelete} title="Delete menu?"
      description={`“${saved.title}” and all its menu items will be removed from your store.`}
      confirmLabel="Delete menu" danger busy={busy} onConfirm={() => void submit("DELETE")} />
  </Page>;
}
