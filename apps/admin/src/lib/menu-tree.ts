import type { MenuDraftItem } from "./menu.ts";

export const MAX_MENU_ITEMS = 250;
export type DropPosition = "before" | "inside" | "after";

export function menuItemCount(items: MenuDraftItem[]): number {
  return items.reduce((total, item) => total + 1 + menuItemCount(item.items), 0);
}

function height(item: MenuDraftItem): number {
  return 1 + Math.max(0, ...item.items.map(height));
}

type Location = { item: MenuDraftItem; siblings: MenuDraftItem[]; depth: number };

function locate(items: MenuDraftItem[], id: string, depth = 1): Location | undefined {
  for (const item of items) {
    if (item.id === id) return { item, siblings: items, depth };
    const child = locate(item.items, id, depth + 1);
    if (child) return child;
  }
}

export function moveMenuItem(items: MenuDraftItem[], sourceId: string, targetId: string, position: DropPosition): MenuDraftItem[] {
  const next = structuredClone(items);
  const source = locate(next, sourceId);
  const target = locate(next, targetId);
  if (!source || !target) return items;
  if (sourceId === targetId || locate(source.item.items, targetId)) {
    throw new Error("Choose a destination outside this item and its children.");
  }
  const depth = target.depth + (position === "inside" ? 1 : 0);
  if (depth + height(source.item) - 1 > 3) throw new Error("Menus can nest up to three levels. Move this item to a higher level.");

  source.siblings.splice(source.siblings.indexOf(source.item), 1);
  if (position === "inside") target.item.items.push(source.item);
  else {
    const index = target.siblings.indexOf(target.item) + (position === "after" ? 1 : 0);
    target.siblings.splice(index, 0, source.item);
  }
  return next;
}

export function addMenuItem(items: MenuDraftItem[], item: MenuDraftItem): MenuDraftItem[] {
  if (menuItemCount(items) + 1 + menuItemCount(item.items) > MAX_MENU_ITEMS) {
    throw new Error(`A menu can have up to ${MAX_MENU_ITEMS} items. Remove an item to add another.`);
  }
  return [...items, item];
}

export function replaceMenuItem(items: MenuDraftItem[], item: MenuDraftItem): MenuDraftItem[] {
  const next = structuredClone(items);
  const current = locate(next, item.id);
  if (current) current.siblings[current.siblings.indexOf(current.item)] = item;
  return next;
}

export function removeMenuItem(items: MenuDraftItem[], id: string): MenuDraftItem[] {
  const next = structuredClone(items);
  const current = locate(next, id);
  if (current) current.siblings.splice(current.siblings.indexOf(current.item), 1);
  return next;
}
