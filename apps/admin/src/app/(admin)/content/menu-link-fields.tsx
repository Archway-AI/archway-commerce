"use client";

import type { MenuDraftItem, MenuItemType } from "@/lib/menu.ts";
import { ReferencePicker, type ReferenceKind } from "./reference-picker.tsx";
import { SelectField } from "@archwayai/ui/ui";

type LinkChoice = { label: string; picker?: ReferenceKind };
export const links: Record<MenuItemType, LinkChoice> = {
  FRONTPAGE: { label: "Home page" },
  PRODUCT: { label: "Product", picker: "products" },
  COLLECTION: { label: "Collection", picker: "collections" },
  PAGE: { label: "Page", picker: "pages" },
  BLOG: { label: "Blog", picker: "blogs" },
  ARTICLE: { label: "Article", picker: "articles" },
  CATALOG: { label: "All products" },
  COLLECTIONS: { label: "All collections" },
  SEARCH: { label: "Search" },
  SHOP_POLICY: { label: "Shop policy", picker: "policies" },
  CUSTOMER_ACCOUNT_PAGE: { label: "Customer account" },
  HTTP: { label: "Web address" },
  METAOBJECT: { label: "Metaobject" },
};

export function menuLinkNeedsResource(type: MenuItemType) {
  return !!links[type].picker || type === "METAOBJECT";
}

export function menuLinkLabel(item: MenuDraftItem) {
  const label = links[item.type].label;
  if (menuLinkNeedsResource(item.type)) return item.resourceTitle || `Broken link · ${label}`;
  return item.type === "HTTP" ? item.url || label : label;
}

export function menuLinkError(item: MenuDraftItem, original?: MenuDraftItem): string | null {
  if (menuLinkNeedsResource(item.type) && !item.resourceId) return "Choose a destination for this link.";
  if (item.type === "HTTP") {
    const retained = original?.type === "HTTP" && original.url === item.url;
    if (!item.url || !URL.canParse(item.url) || (!retained && !/^https?:\/\//i.test(item.url))) {
      return "Enter a web address starting with http:// or https://.";
    }
  }
  return null;
}

export function MenuLinkFields({ item, onChange }: { item: MenuDraftItem; onChange: (value: MenuDraftItem) => void }) {
  const choice = links[item.type];
  return <>
    <label className="cms-field">Link type
      <SelectField aria-label="Link type" value={item.type} onValueChange={type => onChange({ ...item, type: type as MenuItemType,
        resourceId: null, resourceTitle: null, url: null, tags: [] })}
        options={Object.entries(links).filter(([type]) => type !== "METAOBJECT" || item.type === "METAOBJECT")
          .map(([value, link]) => ({ value, label: link.label }))} />
    </label>
    {item.type === "HTTP" && <label className="cms-field">Web address
      <input type="url" maxLength={2048} placeholder="https://example.com" value={item.url ?? ""}
        onChange={event => onChange({ ...item, url: event.target.value })} />
    </label>}
    {menuLinkNeedsResource(item.type) && <div className="space-y-2">
      {item.resourceTitle && <p className="text-sm">{item.resourceTitle}</p>}
      {choice.picker && <ReferencePicker key={choice.picker} kind={choice.picker} label={`Choose ${choice.label.toLowerCase()}`}
        excluded={[]} onPick={picked => onChange({ ...item, resourceId: picked.gid, resourceTitle: picked.title })} />}
    </div>}
  </>;
}
