export type MenuItemType = "ARTICLE" | "BLOG" | "CATALOG" | "COLLECTION" | "COLLECTIONS"
  | "CUSTOMER_ACCOUNT_PAGE" | "FRONTPAGE" | "HTTP" | "METAOBJECT" | "PAGE" | "PRODUCT" | "SEARCH" | "SHOP_POLICY";

export type MenuDraftItem = {
  id: string;
  title: string;
  type: MenuItemType;
  resourceId: string | null;
  resourceTitle: string | null;
  url: string | null;
  tags: string[];
  items: MenuDraftItem[];
};

type MenuReadItem = Omit<MenuDraftItem, "items"> & { resourceGid: string | null; items: MenuReadItem[] };
type MenuDraft = { handle: string; title: string; items: MenuDraftItem[] };
export type MenuDetail = { id: string; version: number; title: string; handle: string; items: MenuReadItem[] };

export function menuDraft(menu: Pick<MenuDetail, "handle" | "title" | "items">): MenuDraft {
  function read(item: MenuReadItem): MenuDraftItem {
    return { id: item.id, title: item.title, type: item.type, tags: item.tags, url: item.url,
      resourceId: item.resourceGid, resourceTitle: item.resourceTitle, items: item.items.map(read) };
  }
  return { handle: menu.handle, title: menu.title, items: menu.items.map(read) };
}

type MenuWriteItem = Pick<MenuDraftItem, "title" | "type" | "tags"> & { resourceId?: string; url?: string; items: MenuWriteItem[] };

export function menuPayload(draft: MenuDraft, expectedVersion: number) {
  function write(item: MenuDraftItem): MenuWriteItem {
    return { title: item.title, type: item.type, tags: item.tags, items: item.items.map(write),
      ...(item.resourceId ? { resourceId: item.resourceId } : {}), ...(item.url ? { url: item.url } : {}) };
  }
  return { title: draft.title.trim(), handle: draft.handle.trim(), items: draft.items.map(write), expectedVersion };
}
