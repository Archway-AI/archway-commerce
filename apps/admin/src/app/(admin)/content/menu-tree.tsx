"use client";

import { useRef, useState, type DragEvent, type FormEvent } from "react";
import { ArrowDown, ArrowUp, GripVertical, IndentDecrease, IndentIncrease, Plus } from "lucide-react";

import { Card } from "@/components/ui.tsx";
import { Button } from "@/components/ui/button.tsx";
import { ConfirmDialog } from "@/components/ui/dialog.tsx";
import type { MenuDraftItem } from "@/lib/menu.ts";
import { addMenuItem, MAX_MENU_ITEMS, menuItemCount, moveMenuItem, removeMenuItem, replaceMenuItem, type DropPosition } from "@/lib/menu-tree.ts";
import { links, MenuLinkFields, menuLinkError, menuLinkLabel } from "./menu-link-fields.tsx";

type ItemEditor = { mode: "add" | "edit"; original: MenuDraftItem; item: MenuDraftItem };
type DropTarget = { id: string; position: DropPosition };

function dropPosition(event: DragEvent<HTMLDivElement>, startX: number): DropPosition {
  if (event.clientX - startX >= 24) return "inside";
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
  const startX = useRef(0);
  const [dragging, setDragging] = useState<MenuDraftItem | null>(null);
  const [drop, setDrop] = useState<DropTarget | null>(null);
  const [moveId, setMoveId] = useState<string | null>(null);
  const editing = editor !== null && JSON.stringify(editor.item) !== JSON.stringify(editor.original);
  const count = menuItemCount(items);

  function openEditor(item?: MenuDraftItem) {
    setMoveId(null);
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
      const moved = moveMenuItem(items, source.id, target.id, position);
      closeEditor();
      onChange(moved);
      setError(null);
      setStatus(`Moved ${source.title} ${position === "inside" ? "under" : position} ${target.title}.`);
      if (control) requestAnimationFrame(() => {
        const button = document.getElementById(control) as HTMLButtonElement | null;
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
      className={parent ? "ml-3 space-y-1 border-l border-line pl-2 pt-1 sm:ml-5 sm:pl-3" : "-mx-4"}>
      {siblings.map((item, index) => {
        const targetError = menuLinkError(item, item);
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
          <div className={`flex flex-wrap items-center gap-1.5 border-b border-line px-4 py-2 ${editor?.item.id === item.id ? "bg-surface-strong" : ""} ${cue}`}
            onDragOver={event => {
              if (!dragging || disabled) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              const position = dropPosition(event, startX.current);
              if (highlight !== position) setDrop({ id: item.id, position });
            }}
            onDragLeave={event => {
              if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDrop(null);
            }}
            onDrop={event => {
              event.preventDefault();
              if (dragging) move(dragging, item, dropPosition(event, startX.current));
              endDrag();
            }}>
            <button type="button" disabled={disabled || editing} draggable={!disabled && !editing}
              aria-label={`Drag ${item.title}`} aria-expanded={moveId === item.id}
              onClick={() => setMoveId(moveId === item.id ? null : item.id)}
              title={`Drag ${item.title} or click to move`} className="cursor-grab text-muted active:cursor-grabbing"
              onDragStart={event => {
                event.dataTransfer.setData("text/plain", item.id);
                event.dataTransfer.effectAllowed = "move";
                startX.current = event.clientX;
                setDragging(item);
              }} onDragEnd={endDrag}><GripVertical size={16} aria-hidden /></button>
            <div className="flex min-w-24 flex-1 flex-col items-baseline gap-1 sm:flex-row sm:gap-2">
              <button id={`menu-item-${item.id}`} type="button" disabled={disabled || editing} aria-label={`Edit ${item.title}`}
                onClick={() => openEditor(item)} className="block max-w-full truncate text-left font-medium max-sm:whitespace-normal max-sm:[overflow-wrap:anywhere]">{item.title}</button>
              <span className={`shrink-0 truncate text-sm ${targetError ? "text-danger" : "text-muted"}`} title={menuLinkLabel(item)}>{targetError ? menuLinkLabel(item) : links[item.type].label}</span>
            </div>
            {highlight && <span className="text-xs text-muted">{highlight === "inside" ? "Nest inside" : `Insert ${highlight}`}</span>}
            <div className="flex flex-wrap items-center justify-end gap-1">
              <Button type="button" variant="ghost" size="sm" disabled={disabled || editing} onClick={() => openEditor(item)}>Edit</Button>
              {moveId === item.id && (
                <div className="flex flex-wrap">
                  {moves.map(({ label, icon: Icon, target, position }, i) => <Button key={label} id={`menu-move-${item.id}-${i}`} type="button" variant="ghost" size="icon"
                    disabled={disabled || editing || !target} title={label} aria-label={label}
                    onClick={event => target && move(item, target, position, event.currentTarget.id)}><Icon size={15} aria-hidden /></Button>)}
                </div>
              )}
              <Button type="button" variant="ghost" size="sm" disabled={disabled || editing} aria-label={`Remove ${item.title}`}
                title={`Remove ${item.title}`} onClick={() => { closeEditor(); setRemoving(item); }}>Remove</Button>
            </div>
          </div>
          {targetError && <p role="alert" className="mt-1 text-sm text-danger">{targetError}</p>}
          {error?.id === item.id && <p role="alert" className="banner banner-warn mt-1">{error.message}</p>}
          {item.items.length > 0 && renderItems(item.items, item)}
        </li>;
      })}
    </ol>;
  }

  return <><div className="min-w-0 lg:row-span-2"><Card title="Menu items"
    description={items.length ? "Drag to reorder. Move an item right to nest it." : undefined}
    >
    <span role="status" className="sr-only">{status}</span>
    {count < MAX_MENU_ITEMS && <p className="text-xs text-muted">Up to {MAX_MENU_ITEMS} items.</p>}
    {count >= MAX_MENU_ITEMS && <p className="mb-3 text-sm text-muted">A menu can have up to {MAX_MENU_ITEMS} items. Remove an item to add another.</p>}
    {items.length ? renderItems(items) : <p className="text-muted">Add the first link to this menu.</p>}
    <Button type="button" variant="secondary" disabled={disabled || editing || count >= MAX_MENU_ITEMS} onClick={() => openEditor()}>
      <Plus size={16} aria-hidden /> Add menu item
    </Button>
    </Card></div>
    {editor && <Card title={editor.mode === "edit" ? "Edit menu item" : "Add menu item"}>
      {editor && <form aria-label={editor.mode === "edit" ? "Edit menu item" : "Add menu item"} onSubmit={apply} className="space-y-4">
        <label className="cms-field">Label<input required maxLength={255} value={editor.item.title} disabled={disabled}
          onChange={event => edit({ ...editor.item, title: event.target.value })} /></label>
        <MenuLinkFields item={editor.item} onChange={edit} />
        {editError && <p role="alert" className="banner banner-warn">{editError}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={closeEditor}>Cancel</Button>
          <Button type="submit" variant="secondary" disabled={disabled}>{editor.mode === "add" ? "Add item" : "Done"}</Button>
        </div>
      </form>}
    </Card>}
    <ConfirmDialog open={!!removing} onOpenChange={open => { if (!open) setRemoving(null); }} title="Remove menu item"
      description={`Remove “${removing?.title}”${removing?.items.length ? " and all its children" : ""} from this menu?`}
      confirmLabel="Remove item" danger busy={disabled} onConfirm={() => {
        if (removing) onChange(removeMenuItem(items, removing.id));
        setRemoving(null);
        setError(null);
      }} />
  </>;
}
