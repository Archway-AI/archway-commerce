"use client";

import { MoreHorizontal } from "lucide-react";
import type { ReactNode } from "react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "../../../../components/ui/dropdown-menu.tsx";

/** Group row actions in one menu. `label` identifies the row for screen readers. */
export function RowMenu({ label, children }: { label: string; children: ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger aria-label={`More actions for ${label}`} className="inline-flex size-8 items-center justify-center rounded-[var(--radius-sm)] text-muted hover:bg-hover hover:text-fg data-[state=open]:bg-hover">
        <MoreHorizontal className="size-4" aria-hidden />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}
