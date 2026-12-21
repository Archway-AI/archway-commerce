"use client";

import Link from "next/link";
import { ChevronDown } from "lucide-react";
import { Button } from "../../../components/ui/button.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu.tsx";
import { DISCOUNT_TYPES } from "./discount-info.ts";

/** The Create discount button opens a menu of four discount types. */
export function CreateDiscountMenu() {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" data-archway-action="cm.discount.create">
          Create discount <ChevronDown className="size-3.5" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        {DISCOUNT_TYPES.map((t) => (
          <DropdownMenuItem key={t.type} asChild className="flex-col items-start gap-0.5 py-2">
            <Link href={`/discounts/new?type=${t.type}`}>
              <span className="block text-[13px] font-medium text-fg">{t.label}</span>
              <span className="block text-xs text-muted">{t.hint}</span>
            </Link>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
