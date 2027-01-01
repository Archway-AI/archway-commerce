"use client";

import { useState } from "react";
import { Button } from "../../../../../../components/ui/button.tsx";
import { ProfileProductsDialog } from "../../shipping-profiles-dialogs.tsx";
import type { ProfileView } from "../../shipping-profiles-model.ts";

/** Opens the product assignment dialog directly from a custom shipping profile page. */
export function ProfileProductsButton({ profile }: { profile: ProfileView }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button type="button" variant="secondary" className="min-h-9" onClick={() => setOpen(true)}>
        Manage products
      </Button>
      {open && <ProfileProductsDialog open onOpenChange={setOpen} profile={profile} />}
    </>
  );
}
