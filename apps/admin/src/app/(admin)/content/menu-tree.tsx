"use client";

import { useState, type DragEvent, type FormEvent } from "react";
import { ArrowDown, ArrowUp, GripVertical, IndentDecrease, IndentIncrease, Plus, Trash2 } from "lucide-react";
import { ModalDialog } from "@/components/modal-dialog.tsx";
import { Card } from "@/components/ui.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmDialog } from "@/components/ui/dialog.tsx";
import type { MenuDraftItem } from "@/lib/menu.ts";
import { addMenuItem, MAX_MENU_ITEMS, menuItemCount, moveMenuItem, removeMenuItem, replaceMenuItem, type DropPosition } from "@/lib/menu-tree.ts";
import { MenuLinkFields, menuLinkError, menuLinkLabel } from "./menu-link-fields.tsx";

type ItemEditor = { mode: "add" | "edit"; original: MenuDraftItem; item: MenuDraftItem };
type DropTarget = { id: string; position: DropPosition };

function dropPosition(event: DragEvent<HTMLDivElement>): DropPosition {
  const row = event.currentTarget.getBoundingClientRect();
  const fraction = (event.clientY - row.top) / row.height;
  if (fraction < 0.3) return "before";
  if (fraction > 0.7) return "after";
  return "inside";
}

export function MenuTree({ items, onChange, disabled, onEditingChange }: {
  items: MenuDraftItem[]; onChange: (items: MenuDraftItem[]) => void; disabled: boolean;
  onEditingChange?: (dirty: boolean) => void;
}) {
  const [editor, setEditor] = useState<ItemEditor | null>(null);
  const [removing, setRemoving] = useState<MenuDraftItem | null>(null);
  const [error, setError] = useState<{ id: string; message: string } | null>(null);
  const [status, setStatus] = useState("");
  const [editError, setEditError] = useState("");
  const [dragging, setDragging] = useState<MenuDraftItem | null>(null);
  const [drop, setDrop] = useState<DropTarget | null>(null);
  const count = menuItemCount(items);

  function openEditor(item?: MenuDraftItem) {
    const original: MenuDraftItem = item ?? {
      id: crypto.randomUUID(), title: "", type: "HTTP", url: null, resourceId: null, resourceTitle: null, tags: [], items: [],
    };
    setEditor({ mode: item ? "edit" : "add", original, item: original });
    setEditError("");
    setError(null);
  }

  function closeEditor() {
    setEditor(null);
    onEditingChange?.(false);
  }

  function edit(item: MenuDraftItem) {
    if (!editor) return;
    setEditor({ ...editor, item });
    setEditError("");
    onEditingChange?.(JSON.stringify(item) !== JSON.stringify(editor.original));
  }

  function apply(event: FormEvent) {
    event.preventDefault();
    if (!editor || disabled) return;
    const item = { ...editor.item, title: editor.item.title.trim() };
    const invalid = !item.title ? "Enter a label for this item." : menuLinkError(item, editor.original);
    if (invalid) {
      setEditError(invalid);
      return;
    }
    try {
      onChange(editor.mode === "add" ? addMenuItem(items, item) : replaceMenuItem(items, item));
      closeEditor();
    } catch (reason) {
      setEditError(reason instanceof Error ? reason.message : "Could not add the item.");
    }
  }

  function move(source: MenuDraftItem, target: MenuDraftItem, position: DropPosition, control?: string) {
    if (disabled) return;
    try {
      onChange(moveMenuItem(items, source.id, target.id, position));
      setError(null);
      setStatus(`Moved ${source.title} ${position === "inside" ? "under" : position} ${target.title}.`);
      if (control) requestAnimationFrame(() => {
        const active = document.activeElement;
        const button = document.getElementById(control) as HTMLButtonElement | null;
        // Restore focus only when React's reorder dropped it to body or left it on this control; never steal focus the user already moved elsewhere.
        if (active && active !== document.body && active !== button) return;
        if (button && !button.disabled) button.focus();
        else document.getElementById(`menu-item-${source.id}`)?.focus();
      });
    } catch (reason) {
      setError({ id: control ? source.id : target.id, message: reason instanceof Error ? reason.message : "Could not move this item." });
      setStatus("");
    }
  }

  function endDrag() { setDragging(null); setDrop(null); }

  function renderItems(siblings: MenuDraftItem[], parent?: MenuDraftItem) {
    return <ol aria-label={parent ? `Items under ${parent.title}` : "Menu items"}
      className={parent ? "ml-3 space-y-1 border-l border-line pl-2 pt-1 sm:ml-5 sm:pl-3" : "space-y-1"}>
      {siblings.map((item, index) => {
        const previous = siblings[index - 1], next = siblings[index + 1];
        const highlight = drop?.id === item.id ? drop.position : null;
        const moves = [
          { label: `Move ${item.title} up`, icon: ArrowUp, target: previous, position: "before" },
          { label: `Move ${item.title} down`, icon: ArrowDown, target: next, position: "after" },
          { label: `Indent ${item.title}`, icon: IndentIncrease, target: previous, position: "inside" },
          { label: `Outdent ${item.title}`, icon: IndentDecrease, target: parent, position: "after" },
        ] as const;
        const cue = highlight === "inside" ? "ring-2 ring-inset ring-focus" :
          highlight === "before" ? "border-t-2 border-t-focus" : highlight === "after" ? "border-b-2 border-b-focus" : "";
        return <li key={item.id} aria-label={item.title}>
          <div className={`flex flex-wrap items-center gap-1.5 rounded-md border border-line px-2 py-2 ${cue}`}
            onDragOver={event => {
              if (!dragging || disabled) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              const position = dropPosition(event);
              if (highlight !== position) setDrop({ id: item.id, position });
            }}
            onDragLeave={event => {
              if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDrop(null);
            }}
            onDrop={event => {
              event.preventDefault();
              if (dragging) move(dragging, item, dropPosition(event));
              endDrag();
            }}>
            <span draggable={!disabled} aria-label={`Drag ${item.title}`} role="img"
              title={`Drag ${item.title}`} className="cursor-grab text-muted active:cursor-grabbing"
              onDragStart={event => {
                event.dataTransfer.setData("text/plain", item.id);
                event.dataTransfer.effectAllowed = "move";
                setDragging(item);
              }} onDragEnd={endDrag}><GripVertical size={16} aria-hidden /></span>
            <div className="min-w-24 flex-1">
              <button id={`menu-item-${item.id}`} type="button" disabled={disabled} aria-label={`Edit ${item.title}`}
                onClick={() => openEditor(item)} className="block max-w-full truncate text-left font-medium hover:underline">{item.title}</button>
              <span className={`block truncate text-xs ${menuLinkError(item, item) ? "text-danger" : "text-muted"}`}>{menuLinkLabel(item)}</span>
            </div>
            {highlight && <span className="text-xs text-muted">{highlight === "inside" ? "Nest inside" : `Insert ${highlight}`}</span>}
            <div className="flex items-center gap-0.5">
              {moves.map(({ label, icon: Icon, target, position }, i) => <Button key={label} id={`menu-move-${item.id}-${i}`} type="button" variant="ghost" size="icon"
                disabled={disabled || !target} title={label} aria-label={label}
                onClick={event => target && move(item, target, position, event.currentTarget.id)}><Icon size={15} aria-hidden /></Button>)}
              <Button type="button" variant="ghost" size="icon" disabled={disabled} aria-label={`Remove ${item.title}`}
                title={`Remove ${item.title}`} onClick={() => setRemoving(item)}><Trash2 size={15} aria-hidden /></Button>
            </div>
          </div>
          {error?.id === item.id && <p role="alert" className="banner banner-warn mt-1">{error.message}</p>}
          {item.items.length > 0 && renderItems(item.items, item)}
        </li>;
      })}
    </ol>;
  }

  return <Card title="Menu items"
    description={items.length ? "Drag to the top or bottom of a row to reorder, or its center to nest. You can also use the arrow buttons." : undefined}
    actions={<Button type="button" variant="secondary" disabled={disabled || count >= MAX_MENU_ITEMS} onClick={() => openEditor()}>
      <Plus size={15} aria-hidden />Add menu item
    </Button>}>
    <span role="status" className="sr-only">{status}</span>
    {count >= MAX_MENU_ITEMS && <p className="mb-3 text-sm text-muted">A menu can have up to {MAX_MENU_ITEMS} items. Remove an item to add another.</p>}
    {items.length ? renderItems(items) : <p className="text-muted">Add the first link to this menu.</p>}
    <ModalDialog open={!!editor} onClose={closeEditor} title={editor?.mode === "edit" ? "Edit menu item" : "Add menu item"}>
      {editor && <form onSubmit={apply} className="space-y-4">
        <label className="cms-field">Label<input required maxLength={255} value={editor.item.title} disabled={disabled}
          onChange={event => edit({ ...editor.item, title: event.target.value })} /></label>
        <MenuLinkFields item={editor.item} onChange={edit} />
        {editError && <p role="alert" className="banner banner-warn">{editError}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={closeEditor}>Cancel</Button>
          <Button type="submit" disabled={disabled}>{editor.mode === "add" ? "Add item" : "Apply changes"}</Button>
        </div>
      </form>}
    </ModalDialog>
    <ConfirmDialog open={!!removing} onOpenChange={open => { if (!open) setRemoving(null); }} title="Remove menu item"
      description={`Remove “${removing?.title}”${removing?.items.length ? " and all its children" : ""} from this menu?`}
      confirmLabel="Remove item" danger busy={disabled} onConfirm={() => {
        if (removing) onChange(removeMenuItem(items, removing.id));
        setRemoving(null);
        setError(null);
      }} />
  </Card>;
}
