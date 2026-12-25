"use client";

import { useState } from "react";
import { Download } from "lucide-react";
import { BUTTON_SECONDARY } from "./page.tsx";
import { Button } from "./ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog.tsx";
import { activeExportFilters, exportScopedHref, type ExportResource, type ExportScope } from "../lib/export.ts";

export function ExportDialogButton({
  resource,
  label = "Export",
  entityPlural,
  params,
  action,
}: {
  resource: ExportResource;
  label?: string;
  entityPlural: string;
  params: Record<string, string>;
  action: string;
}) {
  const filters = activeExportFilters(params);
  const hasFilters = filters.length > 0;
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<ExportScope>(hasFilters ? "filtered" : "all");
  const [format, setFormat] = useState<"spreadsheet" | "plain">("spreadsheet");

  const href = exportScopedHref(resource, params, hasFilters ? scope : "all");

  function triggerDownload() {
    const a = document.createElement("a");
    a.href = href;
    a.download = "";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setOpen(false);
  }

  return (
    <>
      <button
        type="button"
        data-archway-action={action}
        onClick={() => setOpen(true)}
        className={BUTTON_SECONDARY}
      >
        <Download className="mr-1.5 size-3.5" aria-hidden />
        {label}
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Export {entityPlural}</DialogTitle>
            <DialogDescription>Choose which {entityPlural} and CSV format to download.</DialogDescription>
          </DialogHeader>

          <div className="space-y-4 px-4 py-4 text-[13px]">
            <fieldset className="space-y-2">
              <legend className="text-xs font-semibold text-fg">Export</legend>
              {hasFilters && (
                <label className="flex items-start gap-2 text-fg">
                  <input
                    type="radio"
                    name="export-scope"
                    checked={scope === "filtered"}
                    onChange={() => setScope("filtered")}
                    className="mt-0.5 size-4"
                  />
                  <span>
                    Matching current search and filters
                    <span className="block text-xs text-muted">
                      Filters: {filters.map(([k, v]) => `${k}=${v}`).join(", ")}
                    </span>
                  </span>
                </label>
              )}
              <label className="flex items-start gap-2 text-fg">
                <input
                  type="radio"
                  name="export-scope"
                  checked={!hasFilters || scope === "all"}
                  onChange={() => setScope("all")}
                  className="mt-0.5 size-4"
                />
                <span>All {entityPlural}</span>
              </label>
            </fieldset>

            <fieldset className="space-y-2 border-t border-line pt-3">
              <legend className="text-xs font-semibold text-fg">Export as</legend>
              <label className="flex items-start gap-2 text-fg">
                <input
                  type="radio"
                  name="export-format"
                  checked={format === "spreadsheet"}
                  onChange={() => setFormat("spreadsheet")}
                  className="mt-0.5 size-4"
                />
                <span>CSV for Excel, Numbers, or other spreadsheet programs</span>
              </label>
              <label className="flex items-start gap-2 text-fg">
                <input
                  type="radio"
                  name="export-format"
                  checked={format === "plain"}
                  onChange={() => setFormat("plain")}
                  className="mt-0.5 size-4"
                />
                <span>Plain CSV file</span>
              </label>
            </fieldset>
          </div>

          <DialogFooter>
            <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="button" onClick={triggerDownload} data-testid="confirm-export-btn">
              Export {entityPlural}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
