import type { ReactNode } from "react";

/** Detail pages give cards two thirds of the width and stack the sidebar below them on phones. */
export function DetailLayout({ main, aside }: { main: ReactNode; aside: ReactNode }) {
  return (
    <div className="grid gap-5 lg:grid-cols-3" data-testid="detail-layout">
      <div className="min-w-0 space-y-5 lg:col-span-2">{main}</div>
      <aside className="min-w-0 space-y-5" aria-label="Details">{aside}</aside>
    </div>
  );
}
