import Link from "next/link";
import { ChevronDown } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu.tsx";
import { BUTTON_SECONDARY } from "@/components/page.tsx";

export function PeriodMenu({ field, value, options, params }: {
  field: "preset" | "range" | "interval" | "compare";
  value: string;
  options: readonly { key: string; label: string }[];
  params: Record<string, string | undefined>;
}) {
  const selected = options.find(option => option.key === value);
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <button className={BUTTON_SECONDARY} type="button">
        {field === "compare" && <span className="font-normal text-dim">Compare</span>}{field === "interval" && <span className="font-normal text-dim">By</span>}{selected?.label ?? value}<ChevronDown className="size-3" aria-hidden />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      {options.filter(option => option.key !== "custom").map(option => {
        const search = new URLSearchParams();
        for (const [key, item] of Object.entries(params)) {
          if (typeof item === "string") search.set(key, item);
        }
        if (field === "preset") {
          search.delete("from");
          search.delete("to");
        }
        search.set(field, option.key);
        return <DropdownMenuItem key={option.key} asChild>
          <Link prefetch={false} href={`?${search}`}>{option.label}</Link>
        </DropdownMenuItem>;
      })}
    </DropdownMenuContent>
  </DropdownMenu>;
}
