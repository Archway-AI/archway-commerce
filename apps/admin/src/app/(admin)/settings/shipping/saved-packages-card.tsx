"use client";

// Settings > Shipping and delivery > Saved packages: the boxes, envelopes and soft packages live rates are quoted for. The default one is what checkout packs in.
import { useState } from "react";
import { SectionCard, secondaryButton } from "../../../../components/settings-screen.tsx";
import { StatusBadge } from "../../../../components/ui.tsx";
import { DeletePackageDialog, MakeDefaultDialog, PackageDialog } from "./saved-packages-dialogs.tsx";
import { PACKAGE_KIND_LABELS, type PackageView } from "./saved-packages-model.ts";
import { RowMenu } from "./shipping-dialogs.tsx";

export function PackageRow({ pkg, canWrite }: { pkg: PackageView; canWrite: boolean }) {
  const [dialog, setDialog] = useState<"edit" | "default" | "delete" | null>(null);
  const close = (open: boolean) => { if (!open) setDialog(null); };
  return (
    <li className="flex items-start justify-between gap-3 px-3 py-2.5" data-package={pkg.id}>
      <div className="min-w-0 space-y-0.5">
        <p className="flex flex-wrap items-center gap-2 break-words text-sm font-medium text-fg">
          {pkg.name}
          {pkg.isDefault && <StatusBadge label="Default" tone="info" />}
        </p>
        <p className="text-xs text-muted">{`${PACKAGE_KIND_LABELS[pkg.kind]} · ${pkg.lengthMm} × ${pkg.widthMm} × ${pkg.heightMm} mm · ${pkg.emptyWeightGrams} g empty`}</p>
      </div>
      {canWrite && (
        <RowMenu label={`Actions for ${pkg.name}`} items={[
          { label: "Edit package", onSelect: () => setDialog("edit") },
          ...(pkg.isDefault ? [] : [{ label: "Set as default", onSelect: () => setDialog("default") }]),
          { label: "Delete package", destructive: true, onSelect: () => setDialog("delete") },
        ]} />
      )}
      {dialog === "edit" && <PackageDialog open onOpenChange={close} pkg={pkg} />}
      {dialog === "default" && <MakeDefaultDialog open onOpenChange={close} pkg={pkg} />}
      {dialog === "delete" && <DeletePackageDialog open onOpenChange={close} pkg={pkg} />}
    </li>
  );
}

export function SavedPackagesCard({ packages, canWrite }: { packages: readonly PackageView[] | null; canWrite: boolean }) {
  const [adding, setAdding] = useState(false);
  return (
    <SectionCard id="saved-packages" title="Saved packages"
      description="The boxes and envelopes you ship in. The default package is what live carrier rates are quoted for."
      actions={canWrite && packages !== null ? <button type="button" onClick={() => setAdding(true)} className={secondaryButton}>Add package</button> : undefined}>
      {packages === null ? (
        <p role="alert" className="text-xs text-muted">Packages could not be loaded, or your role cannot see them.</p>
      ) : packages.length === 0 ? (
        <p className="text-xs text-muted">No saved packages yet.</p>
      ) : (
        <ul className="divide-y divide-line rounded-[var(--radius-md)] border border-line">
          {packages.map((pkg) => <PackageRow key={pkg.id} pkg={pkg} canWrite={canWrite} />)}
        </ul>
      )}
      {adding && <PackageDialog open onOpenChange={setAdding} />}
    </SectionCard>
  );
}
