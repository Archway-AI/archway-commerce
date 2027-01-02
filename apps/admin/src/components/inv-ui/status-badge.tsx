import type { ReactNode } from "react";
import { Badge } from "../ui/badge.tsx";

export type StatusTone = "neutral" | "info" | "warning" | "success" | "danger";

export function StatusBadge({ label, tone = "neutral", children }: { label?: string; tone?: StatusTone; children?: ReactNode }) {
  return <Badge className="text-[13px] font-normal" variant={tone === "danger" ? "critical" : tone}>{label ?? children}</Badge>;
}
