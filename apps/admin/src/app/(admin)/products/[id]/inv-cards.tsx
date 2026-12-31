"use client";

import { Button, SidePanel } from "@archwayai/ui/ui";
import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { useState } from "react";
import { invWrite } from "../../../../lib/inv/client.ts";
import type { MetafieldRow } from "../../../../lib/inv/catalog.ts";
import type { GridVariantRow } from "../../../../lib/variant-grid.ts";
import type { productSettings } from "./product-inv-cards.tsx";
import { restoreHiddenEdits, scopeProductMetafields, customsPatch, customsProblem, type CustomsDraft, metafieldChanges, metafieldDrafts, metafieldNameProblem } from "../../../../lib/inv/product-cards.ts";
import { publishingChanges, type ProductChannel } from "../../../../lib/channels.ts";
import { PublishingCard } from "./publishing-card.tsx";
import { MetafieldsCard } from "./metafields-card.tsx";
import { taxCodePayload, taxCodeProblem } from "../../../../lib/inv/tax-code.ts";
import { TaxShippingCard } from "./tax-shipping-card.tsx";

export type Settings = Awaited<ReturnType<typeof productSettings>>;

function draftsFrom(p: Settings) {
  return {
    giftCard: p.product.isGiftCard,
    taxCode: p.product.taxCode ?? "",
    variants: Object.fromEntries(p.product.variants.map(v => [v.id, { taxable: v.taxable, requiresShipping: v.requiresShipping, countryOfOrigin: v.countryOfOrigin ?? "", hsCode: v.hsCode ?? "" }])),
    product: metafieldDrafts(p.productMetafields, p.productDefs ?? []),
    variantMf: Object.fromEntries(p.product.variants.map(v => [v.id, metafieldDrafts(p.variantMetafields[v.id] ?? [], p.variantDefs)])),
  };
}

type TaxFlags = CustomsDraft & { taxable: boolean; requiresShipping: boolean };
type Drafts = ReturnType<typeof draftsFrom>;
type Failure = { part: string; error: string; pending?: string; conflict?: boolean };

export function useProductSettings(props: Settings | undefined, rows: GridVariantRow[], channels: ProductChannel[] | undefined, canEdit: boolean, categoryId: string,
  setRow: (key: string, patch: Partial<GridVariantRow>) => void) {
  const [panel, setPanel] = useState<"delivery" | "fields" | null>(null);
  const [snapshot, setSnapshot] = useState<{ drafts: Drafts; rows: GridVariantRow[] }>();
  const [base, setBase] = useState(props);
  const [saved, setSaved] = useState(() => props && draftsFrom(props));
  const [drafts, setDrafts] = useState(saved);
  const [variantId, setVariantId] = useState("");
  const [desired, setDesired] = useState<Record<string, boolean>>({});
  const [published, setPublished] = useState(channels);
  const editable = !!props?.editableMetafields;
  const scoped = base && drafts && scopeProductMetafields(base.productDefs, categoryId, base.productMetafields, drafts.product);
  const pendingHidden = editable && !!scoped?.hiddenEdits.size;
  const changes = canEdit ? publishingChanges(published ?? [], desired) : [];
  const comparable = (value: Drafts | undefined) => JSON.stringify(value, (key, v) => key === "id" || key === "isNew" ? undefined : v);
  const dirty = comparable(drafts) !== comparable(saved) || changes.length > 0;
  function reset(next = base, nextChannels = published) {
    const fresh = next && draftsFrom(next);
    setSaved(fresh);
    setDrafts(fresh);
    setBase(next);
    setPublished(nextChannels);
    setDesired({});
  }
  function patch<K extends keyof Drafts>(key: K, value: Drafts[K]) {
    setDrafts(d => d && ({ ...d, [key]: value }));
  }
  function changeVariant(id: string, change: Partial<TaxFlags>) {
    setDrafts(d => d && ({ ...d, variants: { ...d.variants, [id]: { ...d.variants[id]!, ...change } } }));
  }

  const invalidCode = drafts && Object.values(drafts.variants).some(v => customsProblem(v.hsCode));
  const fields = drafts && scoped ? [...scoped.visible, ...Object.values(drafts.variantMf).flat()] : [];
  const invalid = fields.find(d => d.isNew && (metafieldNameProblem(d) || !d.value.trim()));
  const fieldError = invalid && (metafieldNameProblem(invalid) ?? "Enter a value or remove the empty row.");

  async function save(version: number, synced: GridVariantRow[], completed: string[],
    setVersion: (version: number) => void, setRows: (rows: GridVariantRow[]) => void): Promise<Failure | null> {
    if (!base || !drafts || !scoped || !dirty) return null;
    const { product } = base;
    if (scoped.conflict) return { part: "Metafields", error: "This metafield belongs to a different product category. Check its namespace and key." };
    if (fieldError) return { part: "Metafields", error: fieldError };
    const bad = taxCodeProblem(drafts.taxCode);
    if (bad) return { part: "Tax and shipping", error: bad };
    const taxCode = taxCodePayload(drafts.taxCode);
    const tax = {
      ...(product.taxCode !== undefined && taxCode !== product.taxCode ? { taxCode } : {}),
      ...(product.isGiftCard !== undefined && drafts.giftCard !== product.isGiftCard ? { isGiftCard: drafts.giftCard } : {}),
    };
    const next = { ...base, product: { ...product, variants: [...product.variants] }, variantMetafields: { ...base.variantMetafields } };
    let part = tax.taxCode === undefined ? "Gift card status" : tax.isGiftCard === undefined ? "Tax code" : "Tax code and gift card status";
    const failure = (res: Exclude<Awaited<ReturnType<typeof invWrite>>, { kind: "ok" }>): Failure =>
      res.kind === "pending" ? { part, pending: res.requestId, error: res.reason } : { part, error: res.message, conflict: res.kind === "conflict" };
    try {
      if (Object.keys(tax).length) {
        const res = await invWrite<{ version: number }>(`/products/${product.id}`, { method: "PATCH", body: { expectedVersion: version, ...tax } });
        if (res.kind !== "ok") return failure(res);
        setVersion(res.data.version);
        Object.assign(next.product, tax, { version: res.data.version });
        completed.push(part);
      }
      for (const [index, v] of product.variants.entries()) {
        const row = synced.find(r => r.id === v.id);
        const d = drafts.variants[v.id];
        if (!row || !d) continue;
        const flags = {
          ...customsPatch(v, d),
          ...(v.taxable !== undefined && d.taxable !== v.taxable ? { taxable: d.taxable } : {}),
          ...(v.requiresShipping !== undefined && d.requiresShipping !== v.requiresShipping ? { requiresShipping: d.requiresShipping } : {}),
        };
        if (!Object.keys(flags).length) continue;
        part = `Tax and shipping for ${v.title}`;
        const res = await invWrite<{ version: number }>(`/variants/${v.id}`, { method: "PATCH", body: { expectedVersion: row.version, ...flags } });
        if (res.kind !== "ok") return failure(res);
        next.product.variants[index] = { ...v, ...flags, version: res.data.version };
        synced = synced.map(r => r.id === v.id ? { ...r, version: res.data.version } : r);
        setRows(synced);
        completed.push(part);
      }
      const owners = [
        { ownerType: "PRODUCT", ownerId: product.id, fields: scoped.visible, name: product.title },
        ...product.variants.filter(v => synced.some(r => r.id === v.id)).map(v => ({
          ownerType: "PRODUCTVARIANT", ownerId: v.id, fields: drafts.variantMf[v.id] ?? [], name: v.title,
        })),
      ];
      for (const { ownerType, ownerId, fields, name } of editable ? owners : []) {
        const isProduct = ownerType === "PRODUCT";
        let before: MetafieldRow[] = isProduct ? next.productMetafields : next.variantMetafields[ownerId] ?? [];
        const edits = metafieldChanges(isProduct ? scoped.saved : before, fields);
        for (const method of ["PUT", "DELETE"] as const) {
          const items = method === "PUT" ? edits.set : edits.remove;
          for (let i = 0; i < items.length; i += 25) {
            const batch = items.slice(i, i + 25);
            part = `Metafields for ${name} (${batch[0]?.key})`;
            const res = await invWrite("/metafields", { method, body: { metafields: batch.map(m => ({ ownerType, ownerId, ...m })) } });
            if (res.kind !== "ok") return failure(res);
            before = before.filter(r => !batch.some(m => m.namespace === r.namespace && m.key === r.key));
            if (method === "PUT") before.push(...edits.set.slice(i, i + 25).map(m => ({ ...m, id: "", ownerId, ownerType })));
            if (isProduct) next.productMetafields = before;
            else next.variantMetafields[ownerId] = before;
            completed.push(part);
          }
        }
      }
      if (changes.length) {
        part = "Publishing";
        const res = await fetch(`/api/admin/products/${encodeURIComponent(product.id)}/channels`, {
          method: "PUT", headers: { "content-type": "application/json", "Idempotency-Key": crypto.randomUUID() }, body: JSON.stringify({ channels: changes }),
        });
        const json = await res.json();
        if (res.status === 202) return { part, pending: json.requestId ?? "", error: "Waiting for approval." };
        if (!res.ok || !json.channels) return { part, error: json.userErrors?.[0]?.message ?? json.error ?? "Could not update publishing." };
        setPublished(json.channels);
        setDesired({});
        completed.push(part);
      }
      const fresh = draftsFrom(next);
      fresh.product = restoreHiddenEdits(fresh.product, scoped.hiddenEdits);
      setDrafts(fresh);
      return null;
    } catch {
      return { part, error: "Could not reach the store." };
    } finally {
      setBase(next);
      setSaved(draftsFrom(next));
    }
  }
  const product = base?.product;
  const multi = (product?.variants.length ?? 0) > 1;
  const selected = variantId && drafts?.variantMf[variantId] ? variantId : product?.variants[0]?.id ?? "";
  const publishing = published && <PublishingCard saved={published} desired={desired} canEdit={canEdit}
    onChange={(handle, value) => setDesired(prev => ({ ...prev, [handle]: value }))} />;
  function openPanel(name: "delivery" | "fields") {
    if (!drafts) return;
    setSnapshot({ drafts, rows });
    setPanel(name);
  }
  function cancel() {
    if (snapshot) {
      setDrafts(snapshot.drafts);
      if (panel === "delivery") for (const row of snapshot.rows) setRow(row.key, { weight: row.weight });
    }
    setPanel(null);
  }
  const cards = product && drafts && scoped && panel && (
    <SidePanel title={panel === "delivery" ? "Delivery and taxes" : "Custom fields"} onClose={cancel}
      footer={<div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={cancel}>Cancel</Button>
        <Button onClick={() => setPanel(null)} disabled={panel === "delivery" ? !!invalidCode || !!taxCodeProblem(drafts.taxCode) : !!fieldError}>Done</Button>
      </div>}>
      <p className="mb-3 text-sm text-muted">Save the product to apply these changes.</p>
      {panel === "delivery" ? (
          <TaxShippingCard renderWeight={id => {
            const row = rows.find(item => item.id === id);
            if (!row || row.unknown?.includes("weightGrams")) return <p>Weight · Not known</p>;
            return <label className="grid gap-1 text-[13px] font-medium [&_input]:text-sm [&_input]:font-normal">Weight (g)
              <input aria-label={`Weight in grams for ${row.title}`} inputMode="numeric" value={row.weight}
                className="rounded border border-line-strong bg-bg px-2 py-1"
                onChange={event => setRow(row.key, { weight: event.target.value })} />
            </label>;
          }} variants={product.variants.filter(v => rows.some(r => r.id === v.id))} drafts={drafts.variants} isGiftCard={drafts.giftCard} onGiftCard={(on) => patch("giftCard", on)} taxCodeKnown={product.taxCode !== undefined} taxCode={drafts.taxCode} onTaxCode={(v) => patch("taxCode", v)} onChange={changeVariant} />
      ) : <div className="space-y-3">
      {fieldError && <p role="alert" className="text-sm text-danger">{fieldError}</p>}
      {!base.productDefs && <p role="alert" className="text-sm text-danger">Could not load product metafield definitions. Reload to edit these fields.</p>}
      {base.productDefs && (
        <MetafieldsCard
          title="Product metafields"
          readOnly={!editable}
          empty="No metafields apply to this product yet."
          drafts={scoped.visible}
          onChange={(next) => patch("product", [...scoped.hidden, ...next])}
          headerExtra={base.productDefs.some((d) => d.categoryIds?.length) && (
            <span className="text-xs text-muted">
              {categoryId ? "Showing fields for the selected category." : "Choose a category to see its fields."} Values in other categories are kept.
            </span>
          )}
        />
      )}
      {product.variants.length > 0 && (
        <MetafieldsCard
          title="Variant metafields"
          readOnly={!editable}
          empty="This variant has no metafields yet."
          drafts={drafts.variantMf[selected] ?? []}
          onChange={(next) => setDrafts((d) => d && ({ ...d, variantMf: { ...d.variantMf, [selected]: next } }))}
          headerExtra={
            multi ? (
              <SimpleSelect ariaLabel="Variant" value={selected} onValueChange={setVariantId} disabled={!!invalid && drafts.variantMf[selected]?.includes(invalid) === true} options={product.variants.map((v) => ({ value: v.id, label: v.title }))} className="!w-auto min-w-[10rem]" />
            ) : null
          }
        />
      )}
      </div>}
    </SidePanel>
  );
  const inStore = published?.some(channel => channel.kind === "online_store" && channel.enabled && channel.published);
  return { cards, openPanel, publishing, save, dirty, reset, inStore, pendingHidden };
}
