"use client";

import { SimpleSelect } from "../../../../components/ui/select.tsx";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useRecordVersion } from "../../../../components/record-version.tsx";
import { btn } from "../../../../components/inv-ui/styles.ts";
import { ContextualSaveBar } from "../../../../components/inv-ui/contextual-save-bar.tsx";
import { NoticeBanner, noticeFrom, type Notice } from "../../../../components/inv-ui/notices.tsx";
import { invWrite, type InvWriteResult } from "../../../../lib/inv/client.ts";
import type { MetafieldDefinition, MetafieldRow, ProductView } from "../../../../lib/inv/catalog.ts";
import {
  hasMetafieldChanges,
  metafieldChanges,
  metafieldDrafts,
  metafieldNameProblem,
  restoreHiddenEdits,
  scopeProductMetafields,
  variantDraft,
  variantPatch,
  type MetafieldDraft,
  type VariantDraft,
} from "../../../../lib/inv/product-cards.ts";
import { DuplicateAction } from "./duplicate-action.tsx";
import { InventorySettingsCard } from "./inventory-settings-card.tsx";
import { MetafieldsCard } from "./metafields-card.tsx";
import { taxCodePayload, taxCodeProblem } from "../../../../lib/inv/tax-code.ts";
import { TaxShippingCard } from "./tax-shipping-card.tsx";

export type InvProduct = Pick<ProductView, "id" | "title" | "categoryId" | "isGiftCard" | "taxCode" | "version" | "variants">;

type Props = {
  product: InvProduct;
  editableMetafields: boolean;
  productMetafields: MetafieldRow[];
  productDefs: MetafieldDefinition[] | null;
  variantMetafields: Record<string, MetafieldRow[]>;
  variantDefs: MetafieldDefinition[];
};

type Drafts = {
  giftCard: boolean;
  taxCode: string;
  variants: Record<string, VariantDraft>;
  product: MetafieldDraft[];
  variantMf: Record<string, MetafieldDraft[]>;
};

function draftsFrom(p: Props): Drafts {
  return {
    giftCard: p.product.isGiftCard,
    taxCode: p.product.taxCode ?? "",
    variants: Object.fromEntries(p.product.variants.map((v) => [v.id, variantDraft(v)])),
    product: metafieldDrafts(p.productMetafields, p.productDefs ?? []),
    variantMf: Object.fromEntries(p.product.variants.map((v) => [v.id, metafieldDrafts(p.variantMetafields[v.id] ?? [], p.variantDefs)])),
  };
}

export function InvCards(props: Props) {
  const [base, setBase] = useState(props);
  const { product, productMetafields, variantMetafields } = base;
  const router = useRouter();
  const [version, setVersion] = useRecordVersion(product.version);
  const [drafts, setDrafts] = useState<Drafts>(() => draftsFrom(props));
  const [variantId, setVariantId] = useState(product.variants[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [reloadAfter, setReloadAfter] = useState<{ product: InvProduct; hiddenEdits: ReadonlyMap<string, string | null> } | null>(null);

  const patch = (key: keyof Drafts, value: Drafts[keyof Drafts]) => setDrafts((d) => ({ ...d, [key]: value }));
  const changeVariant = (id: string, change: Partial<VariantDraft>) =>
    setDrafts((d) => ({ ...d, variants: { ...d.variants, [id]: { ...(d.variants[id] as VariantDraft), ...change } } }));

  const variantPatches = product.variants.map((v) => ({ v, patch: variantPatch(v, drafts.variants[v.id] ?? variantDraft(v)) }));
  const scoped = scopeProductMetafields(props.productDefs, props.product.categoryId, productMetafields, drafts.product);
  const pendingHidden = props.editableMetafields && scoped.hiddenEdits.size > 0;
  const changes = props.editableMetafields ? metafieldChanges : () => ({ set: [], remove: [] });
  const productChanges = changes(scoped.saved, scoped.visible);
  const variantChanges = product.variants.map((v) => ({ v, changes: changes(variantMetafields[v.id] ?? [], drafts.variantMf[v.id] ?? []) }));
  const dirty =
    drafts.giftCard !== product.isGiftCard ||
    taxCodePayload(drafts.taxCode) !== product.taxCode ||
    variantPatches.some((x) => Object.keys(x.patch).length > 0) ||
    hasMetafieldChanges(productChanges) ||
    variantChanges.some((x) => hasMetafieldChanges(x.changes));

  if (product !== props.product && (product.id !== props.product.id || !dirty || (reloadAfter && reloadAfter.product !== props.product))) {
    const next = draftsFrom(props);
    if (product.id === props.product.id && props.editableMetafields) {
      // A category change can arrive before a save refresh. Keep the edits hidden at the time of the write.
      next.product = restoreHiddenEdits(next.product, reloadAfter?.hiddenEdits ?? scoped.hiddenEdits);
    }
    setBase(props);
    setDrafts(next);
    setReloadAfter(null);
    if (notice?.kind === "conflict") setNotice(null);
  }

  function discard() {
    setBase(props);
    setReloadAfter(null);
    setDrafts(draftsFrom(props));
    setNotice(null);
  }

  async function save() {
    if (scoped.conflict) {
      setNotice({ kind: "error", message: "This metafield belongs to a different product category. Check its namespace and key." });
      return;
    }
    const named = [...scoped.visible, ...Object.values(drafts.variantMf).flat()].find((d) => d.isNew && metafieldNameProblem(d));
    if (named) {
      setNotice({ kind: "error", message: metafieldNameProblem(named) ?? "Check the metafield names." });
      return;
    }
    const badTaxCode = taxCodeProblem(drafts.taxCode);
    if (badTaxCode) {
      setNotice({ kind: "error", message: `Tax code: ${badTaxCode}` });
      return;
    }
    setBusy(true);
    setNotice(null);
    const savedProduct = { ...product, variants: [...product.variants] };
    let wrote = false;
    let failed: InvWriteResult<unknown> | null = null;
    async function step<T>(path: string, method: string, body: unknown) {
      if (failed) return;
      const res = await invWrite<T>(path, { method, body });
      if (res.kind !== "ok") {
        failed = res;
        return;
      }
      wrote = true;
      return res.data;
    }
    try {
      const nextTaxCode = taxCodePayload(drafts.taxCode);
      const giftCardChanged = drafts.giftCard !== product.isGiftCard;
      const taxCodeChanged = nextTaxCode !== product.taxCode;
      if (giftCardChanged || taxCodeChanged) {
        const result = await invWrite<{ version: number }>(`/products/${product.id}`, {
          method: "PATCH",
          body: { expectedVersion: version, ...(giftCardChanged ? { isGiftCard: drafts.giftCard } : {}), ...(taxCodeChanged ? { taxCode: nextTaxCode } : {}) },
        });
        if (result.kind === "conflict") {
          setNotice({ ...result, onReload: () => window.location.reload() });
          return;
        }
        if (result.kind === "ok") {
          savedProduct.isGiftCard = drafts.giftCard;
          savedProduct.taxCode = nextTaxCode;
          savedProduct.version = result.data.version;
          setVersion(result.data.version);
          wrote = true;
        } else failed = result;
      }
      for (const [index, { v, patch: p }] of variantPatches.entries()) {
        if (Object.keys(p).length === 0) continue;
        const saved = await step<{ version: number }>(`/variants/${v.id}`, "PATCH", { expectedVersion: v.version, ...p });
        if (saved) savedProduct.variants[index] = { ...v, ...p, version: saved.version };
      }
      const owners = [
        { ownerType: "PRODUCT", ownerId: product.id, changes: productChanges },
        ...variantChanges.map((x) => ({ ownerType: "PRODUCTVARIANT", ownerId: x.v.id, changes: x.changes })),
      ];
      for (const { ownerType, ownerId, changes } of owners) {
        for (let i = 0; i < changes.set.length; i += 25) {
          await step("/metafields", "PUT", { metafields: changes.set.slice(i, i + 25).map((m) => ({ ownerType, ownerId, ...m })) });
        }
        for (let i = 0; i < changes.remove.length; i += 25) {
          await step("/metafields", "DELETE", { metafields: changes.remove.slice(i, i + 25).map((m) => ({ ownerType, ownerId, ...m })) });
        }
      }
    } finally {
      setBusy(false);
    }
    const problem = failed ? noticeFrom(failed) : null;
    if (problem) setNotice(problem);
    else setNotice({ kind: "ok", message: pendingHidden ? "Visible changes saved" : "Changes saved" });
    if (!problem || problem.kind === "conflict") setReloadAfter({ product: props.product, hiddenEdits: scoped.hiddenEdits });
    else if (wrote) setBase({ ...base, product: savedProduct });
    if (wrote) router.refresh();
  }

  const multi = product.variants.length > 1;
  const selected = variantId && drafts.variantMf[variantId] ? variantId : (product.variants[0]?.id ?? "");

  return (
    <div className="mt-6 space-y-4" aria-label="More product settings">
      {dirty && (
        <ContextualSaveBar
          message="Unsaved changes"
          note={pendingHidden ? "Save applies to visible changes. Discard also clears unsaved edits for other categories." : "Applies to inventory settings, tax, shipping, gift card status and metafields."}
          onDiscard={discard}
          onSave={() => void save()}
          busy={busy}
        />
      )}
      {!dirty && pendingHidden && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted">
          <p role="status">You have unsaved metafields in another category. Switch back to edit or save them.</p>
          <button type="button" className={btn.secondary} disabled={busy} onClick={discard}>Discard hidden edits</button>
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-fg">Inventory, tax and shipping</h2>
        <DuplicateAction productId={product.id} title={product.title} />
      </div>
      <NoticeBanner notice={notice} />
      <InventorySettingsCard variants={product.variants} drafts={drafts.variants} onChange={changeVariant} />
      <TaxShippingCard variants={product.variants} drafts={drafts.variants} isGiftCard={drafts.giftCard} onGiftCard={(on) => patch("giftCard", on)} taxCode={drafts.taxCode} onTaxCode={(v) => patch("taxCode", v)} onChange={changeVariant} />
      {props.productDefs ? (
        <MetafieldsCard
          title="Product metafields"
          readOnly={!props.editableMetafields}
          empty="No metafields apply to this product yet."
          drafts={scoped.visible}
          onChange={(next) => patch("product", [...scoped.hidden, ...next])}
          headerExtra={props.productDefs.some((d) => d.categoryIds?.length) && (
            <span className="text-xs text-muted">
              {props.product.categoryId ? "Showing fields for the saved category." : "Choose and save a category to see its fields."} Values in other categories are kept.
            </span>
          )}
        />
      ) : <p role="alert" className="text-sm text-danger">Could not load product metafield definitions. Reload to edit these fields.</p>}
      {product.variants.length > 0 && (
        <MetafieldsCard
          title="Variant metafields"
          readOnly={!props.editableMetafields}
          empty="This variant has no metafields yet."
          drafts={drafts.variantMf[selected] ?? []}
          onChange={(next) => setDrafts((d) => ({ ...d, variantMf: { ...d.variantMf, [selected]: next } }))}
          headerExtra={
            multi ? (
              <SimpleSelect ariaLabel="Variant" value={selected} onValueChange={setVariantId} options={product.variants.map((v) => ({ value: v.id, label: v.title }))} className="!w-auto min-w-[10rem]" />
            ) : null
          }
        />
      )}
    </div>
  );
}
