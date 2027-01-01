"use client";

import { Upload } from "lucide-react";
import dynamic from "next/dynamic";
import { useState } from "react";
import type { CsvImportResource } from "../lib/csv-import.ts";
import { BUTTON_SECONDARY } from "./page.tsx";

const CsvImportModal = dynamic(() => import("./csv-import-modal.tsx"), { ssr: false });

export function CsvImportDialogButton({
  resource,
  entityPlural,
  shopCurrency = "USD",
  label = "Import",
  action = "cm.import.start",
}: {
  resource: CsvImportResource;
  entityPlural: string;
  shopCurrency?: string;
  label?: string;
  action?: string;
}) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <button
        type="button"
        data-archway-action={action}
        onClick={() => setOpen(true)}
        className={BUTTON_SECONDARY}
      >
        <Upload className="mr-1.5 size-3.5" aria-hidden />
        {label}
      </button>

      {open && (
        <CsvImportModal
          resource={resource}
          entityPlural={entityPlural}
          shopCurrency={shopCurrency}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}
