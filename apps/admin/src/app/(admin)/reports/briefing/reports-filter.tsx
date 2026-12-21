"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "../../../../components/ui/button.tsx";
import { SimpleSelect } from "../../../../components/ui/select.tsx";

export function LiveUpdates() {
  const router = useRouter();
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused) return;
    const interval = window.setInterval(() => {
      if (!document.hidden) router.refresh();
    }, 30_000);
    return () => window.clearInterval(interval);
  }, [paused, router]);

  return (
    <Button
      variant="secondary"
      title={paused ? "Refresh now and every 30 seconds" : "Updates every 30 seconds"}
      onClick={() => {
        if (paused) router.refresh();
        setPaused(!paused);
      }}
    >
      {paused ? "Resume updates" : "Pause updates"}
    </Button>
  );
}

export function ReportsFilterBar({
  initialRange,
  initialBasis,
  ranges,
}: {
  initialRange: string;
  initialBasis: string;
  ranges: readonly { value: string; label: string }[];
}) {
  const router = useRouter();
  const [range, setRange] = useState(initialRange);
  const [basis, setBasis] = useState(initialBasis);

  function submit(e: FormEvent) {
    e.preventDefault();
    const qs = new URLSearchParams({ range, trafficBasis: basis });
    router.push(`/reports/briefing?${qs.toString()}`);
  }

  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-3">
      <div>
        <label htmlFor="report-range" className="mb-1 block text-xs font-medium text-muted">
          Date window
        </label>
        <SimpleSelect
          id="report-range"
          ariaLabel="Date window"
          value={range}
          onValueChange={setRange}
          options={ranges}
        />
      </div>
      <div>
        <label htmlFor="report-basis" className="mb-1 block text-xs font-medium text-muted">
          Conversion traffic basis
        </label>
        <SimpleSelect
          id="report-basis"
          ariaLabel="Conversion traffic basis"
          value={basis}
          onValueChange={setBasis}
          options={[
            { value: "completed-purchase-session-days", label: "Completed purchase session-days" },
            { value: "purchase-session-days", label: "Purchase session-days" },
          ]}
        />
      </div>
      <div className="flex items-end gap-2">
        <Button type="submit" data-archway-action="reports.filter" className="flex-1">
          Apply
        </Button>
        <Button asChild variant="secondary">
          <Link href="/reports/briefing">Reset</Link>
        </Button>
      </div>
    </form>
  );
}
