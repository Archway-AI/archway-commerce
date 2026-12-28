export type RawCustomerDetail = {
  id: string;
  redacted?: boolean;
  version?: number;
  email?: string;
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
  tags?: string[];
  taxExempt?: boolean;
  note?: string | null;
};

export function customerBulkRow(c: RawCustomerDetail): CustomerBulkRow | null {
  if (c.redacted || typeof c.version !== "number") return null;
  return {
    id: c.id,
    version: c.version,
    unknown: (["email", "firstName", "lastName", "phone", "tags", "taxExempt", "note"] as const).filter(key => c[key] === undefined),
    email: c.email ?? "",
    firstName: c.firstName ?? "",
    lastName: c.lastName ?? "",
    phone: c.phone ?? "",
    tags: (c.tags ?? []).join(", "),
    taxExempt: Boolean(c.taxExempt),
    note: c.note ?? "",
  };
}

export type CustomerBulkRow = {
  unknown?: readonly string[];
  id: string;
  version: number;
  email: string;
  firstName: string;
  lastName: string;
  phone: string;
  tags: string;
  taxExempt: boolean;
  note: string;
};

export type CollectionBulkRow = {
  id: string;
  version: number;
  title: string;
  handle: string;
  sortOrder: string;
  seoTitle: string;
  seoDescription: string;
};

export function parseTagsCsv(text: string): string[] {
  return [...new Set(text.split(",").map((t) => t.trim()).filter(Boolean))];
}

export function customerRowPatch(
  base: CustomerBulkRow,
  draft: CustomerBulkRow,
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  if (draft.firstName.trim() !== base.firstName.trim()) patch.firstName = draft.firstName.trim() || null;
  if (draft.lastName.trim() !== base.lastName.trim()) patch.lastName = draft.lastName.trim() || null;
  if (draft.email.trim() !== base.email.trim()) patch.email = draft.email.trim();
  if (draft.phone.trim() !== base.phone.trim()) patch.phone = draft.phone.trim() || null;
  if (draft.note !== base.note) patch.note = draft.note.trim() || null;
  if (draft.taxExempt !== base.taxExempt) patch.taxExempt = draft.taxExempt;
  const baseTags = parseTagsCsv(base.tags);
  const draftTags = parseTagsCsv(draft.tags);
  if (baseTags.join("\0") !== draftTags.join("\0")) patch.tags = draftTags;
  for (const key of base.unknown ?? []) delete patch[key];
  return Object.keys(patch).length > 0 ? { expectedVersion: base.version, ...patch } : null;
}

export function collectionRowPatch(
  base: CollectionBulkRow,
  draft: CollectionBulkRow,
): Record<string, unknown> | null {
  const patch: Record<string, unknown> = {};
  if (draft.title.trim() !== base.title.trim()) patch.title = draft.title.trim();
  if (draft.handle.trim() !== base.handle.trim()) patch.handle = draft.handle.trim();
  if (draft.sortOrder !== base.sortOrder) patch.sortOrder = draft.sortOrder;
  const seoChanged = draft.seoTitle.trim() !== base.seoTitle.trim() || draft.seoDescription.trim() !== base.seoDescription.trim();
  if (seoChanged) {
    patch.seo = {
      title: draft.seoTitle.trim() || null,
      description: draft.seoDescription.trim() || null,
    };
  }
  return Object.keys(patch).length > 0 ? { expectedVersion: base.version, ...patch } : null;
}
