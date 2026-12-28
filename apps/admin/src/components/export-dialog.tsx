"use client";

import { SelectField } from "@archwayai/ui/ui";
import { useState } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "./ui/dropdown-menu.tsx";
import { Download, MoreHorizontal } from "lucide-react";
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
  phoneMenu = false,
  label = "Export",
  entityPlural,
  params,
  action,
}: {
  resource: ExportResource;
  phoneMenu?: boolean;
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
    a.href = resource === "orders" && format === "spreadsheet"
      ? href + (href.includes("?") ? "&" : "?") + "adminEncoding=utf8-bom"
      : href;
    a.download = "";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setOpen(false);
  }

  return (
    <>
      {!phoneMenu && <button
        type="button"
        data-archway-action={action}
        onClick={() => setOpen(true)}
        className={resource === "orders" ? `${BUTTON_SECONDARY} max-sm:hidden!` : BUTTON_SECONDARY}
      >
        {resource !== "gift-cards" && resource !== "orders" && resource !== "customers" && resource !== "discounts" && resource !== "inventory" && resource !== "products" && <Download className="mr-1.5 size-3.5" aria-hidden />}
        {label}
      </button>}

      {phoneMenu && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className={`${BUTTON_SECONDARY} sm:hidden!`} aria-label="More order actions">
              <MoreHorizontal className="size-4" aria-hidden />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem data-archway-action={action} onSelect={() => setOpen(true)}>{label}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-[30rem]">
          <DialogHeader>
            <DialogTitle>Export {entityPlural}</DialogTitle>
            <DialogDescription>Choose which {entityPlural} to export and a CSV format.</DialogDescription>
          </DialogHeader>

          <div className="space-y-4 px-4 pt-4 text-[13px]">
            {resource === "inventory" && (
              <p>The CSV keeps its original headings. Available means Ready to sell, Committed means For orders,
                Unavailable means Held at checkout and Incoming means On the way. On hand (current) is In stock
                minus Set aside. The file omits units set aside.</p>
            )}
            {resource === "orders" ? <>
              <div className="space-y-1">
                <label className="text-[13px] font-medium" htmlFor="orders-export-scope">Orders to export</label>
                <SelectField id="orders-export-scope" value={hasFilters ? scope : "all"}
                  options={[...(hasFilters ? [{ value: "filtered", label: "Orders matching the current filters" }] : []),
                    { value: "all", label: "All orders" }]}
                  onValueChange={value => setScope(value === "filtered" ? "filtered" : "all")} />
                {hasFilters && scope === "filtered" && <p className="text-xs text-muted [overflow-wrap:anywhere]">
                  {filters.map(([key, value]) => key.replaceAll("_", " ") + " · " + value).join(", ")}
                </p>}
              </div>
              <div className="space-y-1">
                <label className="text-[13px] font-medium" htmlFor="orders-export-format">Format</label>
                <SelectField id="orders-export-format" value={format}
                  options={[{ value: "spreadsheet", label: "CSV for spreadsheets" }, { value: "plain", label: "Plain CSV" }]}
                  onValueChange={value => setFormat(value === "plain" ? "plain" : "spreadsheet")} />
              </div>
            </> : <>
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
            </>}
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
