"use client";

// Add, rename, delete and fill a custom shipping profile. Each runs one governed write through the server action, like the fulfillment service dialogs.
import { useEffect, useId, useRef, useState } from "react";
import { Field, TextInput } from "../../../../components/settings-kit.tsx";
import { ResourcePicker } from "../../../../components/resource-picker.tsx";
import type { Picked } from "../../../../lib/discount-form.ts";
import { ActionDialog, useShippingWrite } from "./fulfillment-services-dialogs.tsx";
import { shippingProfileAction, shippingProfileProductIds } from "./shipping-profiles-actions.ts";
import { MAX_PROFILE_PRODUCTS, PROFILE_NAME_MAX, profileNameProblem, type ProfileView } from "./shipping-profiles-model.ts";

type DialogProps = { open: boolean; onOpenChange: (open: boolean) => void };

/** Add a profile, or rename one. */
export function ProfileNameDialog({ open, onOpenChange, profile }: DialogProps & { profile?: ProfileView | undefined }) {
  const id = useId();
  const write = useShippingWrite(() => onOpenChange(false), shippingProfileAction);
  const [name, setName] = useState(profile?.name ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  // One key per distinct name, so sending the same profile again after a lost answer is not applied twice.
  const key = useRef<{ name: string; key: string } | null>(null);
  const error = problem ?? (write.outcome?.kind === "error" ? write.outcome.fields.name : undefined) ?? undefined;

  function submit() {
    const found = profileNameProblem(name);
    setProblem(found);
    if (found) return;
    if (profile) return name.trim() === profile.name ? onOpenChange(false) : void write.run({ kind: "rename", profile, name });
    if (key.current?.name !== name.trim()) key.current = { name: name.trim(), key: crypto.randomUUID() };
    void write.run({ kind: "create", name, idempotencyKey: key.current.key });
  }

  return (
    <ActionDialog open={open} onOpenChange={onOpenChange} title={profile ? "Rename shipping profile" : "Add shipping profile"}
      action={profile ? "cm.shipping_profile.update" : "cm.shipping_profile.create"} submitLabel={profile ? "Save" : "Create profile"} busyLabel="Saving…"
      busy={write.busy} outcome={write.outcome} onReload={write.reload} onSubmit={submit}>
      <Field id={`${id}-name`} label="Name" help={profile ? "Products in this profile ship with the zones and rates you add to it." : "After saving, choose up to 1,000 products. The general profile covers products without a custom profile."} error={error}>
        <TextInput id={`${id}-name`} value={name} placeholder="Fragile items" error={error} onChange={(v) => { setName(v.slice(0, PROFILE_NAME_MAX + 1)); setProblem(null); }} />
      </Field>
    </ActionDialog>
  );
}

export function DeleteProfileDialog({ open, onOpenChange, profile }: DialogProps & { profile: ProfileView }) {
  const write = useShippingWrite(() => onOpenChange(false), shippingProfileAction);
  return (
    <ActionDialog open={open} onOpenChange={onOpenChange} title="Delete shipping profile" action="cm.shipping_profile.delete" submitLabel="Delete" busyLabel="Deleting…"
      busy={write.busy} outcome={write.outcome} onReload={write.reload} danger onSubmit={() => void write.run({ kind: "delete", profile })}>
      <p className="text-sm">{`Delete ${profile.name}? Its ${profile.zoneCount === 1 ? "zone and rates go" : `${profile.zoneCount} zones and their rates go`} with it, and its products ship with the general profile.`}</p>
    </ActionDialog>
  );
}

/** Replaces the profile's products with the chosen list. A product that is in another profile moves here. */
export function ProfileProductsDialog({ open, onOpenChange, profile }: DialogProps & { profile: ProfileView }) {
  const write = useShippingWrite(() => onOpenChange(false), shippingProfileAction);
  const [items, setItems] = useState<Picked[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void shippingProfileProductIds(profile.id).then((r) => {
      if (!live) return;
      if (r.ok) setItems(r.productIds.map((id) => ({ id, label: id })));
      else setLoadError(r.message);
    }).catch(() => live && setLoadError("The products could not be loaded. Reload the page."));
    return () => { live = false; };
  }, [profile.id]);
  const tooMany = (items?.length ?? 0) > MAX_PROFILE_PRODUCTS;
  return (
    <ActionDialog open={open} onOpenChange={onOpenChange} title={`Products in ${profile.name}`} action="cm.shipping_profile.set_products" submitLabel="Save products" busyLabel="Saving…"
      busy={write.busy || items === null || tooMany} outcome={write.outcome} onReload={write.reload}
      onSubmit={() => items && void write.run({ kind: "set_products", id: profile.id, productIds: items.map((i) => i.id) })}>
      {loadError ? <p role="alert" className="text-xs text-danger">{loadError}</p> : items === null ? <p className="text-xs text-muted">Loading products…</p> : (
        <>
          <ResourcePicker kind="products" label="Search products" items={items} onChange={setItems} />
          <p className={`text-xs ${tooMany ? "text-danger" : "text-muted"}`}>{`${items.length} of ${MAX_PROFILE_PRODUCTS} products. A product in another profile moves here.`}</p>
        </>
      )}
    </ActionDialog>
  );
}
