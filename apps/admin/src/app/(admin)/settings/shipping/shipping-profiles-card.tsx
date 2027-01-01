"use client";

// Settings > Shipping and delivery > Custom shipping profiles: groups of products with their own zones and rates. Products in none ship with the general profile.
import Link from "next/link";
import { useState } from "react";
import { SectionCard, secondaryButton } from "../../../../components/settings-screen.tsx";
import { RowMenu } from "./shipping-dialogs.tsx";
import { DeleteProfileDialog, ProfileNameDialog, ProfileProductsDialog } from "./shipping-profiles-dialogs.tsx";
import type { ProfileView } from "./shipping-profiles-model.ts";

const plural = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

export function ProfileRow({ profile, canWrite }: { profile: ProfileView; canWrite: boolean }) {
  const [dialog, setDialog] = useState<"rename" | "products" | "delete" | null>(null);
  const close = (open: boolean) => { if (!open) setDialog(null); };
  return (
    <li className="flex items-start justify-between gap-3 px-3 py-2.5" data-profile={profile.id}>
      <div className="min-w-0 space-y-0.5">
        <p className="break-words text-sm font-medium text-fg">
          <Link href={`/settings/shipping/profiles/${profile.id}`} className="hover:underline underline-offset-4">
            {profile.name}
          </Link>
        </p>
        <p className="text-xs text-muted">{`${plural(profile.productCount, "product")} · ${plural(profile.zoneCount, "zone")}`}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Link
          href={`/settings/shipping/profiles/${profile.id}`}
          className="text-xs font-medium text-fg underline underline-offset-4 whitespace-nowrap"
        >
          Manage zones &amp; rates
        </Link>
        {canWrite && (
          <RowMenu label={`Actions for ${profile.name}`} items={[
            { label: "Choose products", onSelect: () => setDialog("products") },
            { label: "Rename profile", onSelect: () => setDialog("rename") },
            { label: "Delete profile", destructive: true, onSelect: () => setDialog("delete") },
          ]} />
        )}
      </div>
      {dialog === "rename" && <ProfileNameDialog open onOpenChange={close} profile={profile} />}
      {dialog === "products" && <ProfileProductsDialog open onOpenChange={close} profile={profile} />}
      {dialog === "delete" && <DeleteProfileDialog open onOpenChange={close} profile={profile} />}
    </li>
  );
}

export function ShippingProfilesCard({ profiles, canWrite }: { profiles: readonly ProfileView[] | null; canWrite: boolean }) {
  const [adding, setAdding] = useState(false);
  return (
    <SectionCard id="shipping-profiles" title="Custom shipping profiles"
      description="Give some products their own zones and rates, such as fragile or oversized items. At checkout each profile in the cart is priced on its own."
      actions={canWrite && profiles !== null ? <button type="button" onClick={() => setAdding(true)} className={secondaryButton}>Add shipping profile</button> : undefined}>
      {profiles === null ? (
        <p role="alert" className="text-xs text-muted">Shipping profiles could not be loaded, or your role cannot see them.</p>
      ) : profiles.length === 0 ? (
        <p className="text-xs text-muted">No custom profiles yet. Every product ships with the <Link href="/settings/shipping/profiles/general" className="underline underline-offset-4">general profile</Link>.</p>
      ) : (
        <ul className="divide-y divide-line rounded-[var(--radius-md)] border border-line">
          {profiles.map((profile) => <ProfileRow key={profile.id} profile={profile} canWrite={canWrite} />)}
        </ul>
      )}
      {adding && <ProfileNameDialog open onOpenChange={setAdding} />}
    </SectionCard>
  );
}
