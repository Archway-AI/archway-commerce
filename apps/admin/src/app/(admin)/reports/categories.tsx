"use client";

import { FilterChips } from "@archwayai/ui/ui";
import { useRouter } from "next/navigation";

export function ReportCategories({ value, options }: {
  value: string;
  options: { label: string; value: string }[];
}) {
  const router = useRouter();
  return <FilterChips label="Report categories" value={value} options={options} onValueChange={href => router.push(href)} />;
}
