"use client";

import { useState } from "react";
import { Calendar } from "lucide-react";
import { NativeSelect } from "../../../components/ui/native-select.tsx";
import { DATE_PRESETS, shiftCalendarDay, type DatePresetKey } from "../../../lib/analytics-helpers.ts";

type Range = { preset: DatePresetKey; from: string; to: string };

export function DateRangeBar({ initial, today }: { initial: Range; today: string }) {
  const [range, setRange] = useState(initial);
  return (
    <>
      <div>
        <label htmlFor="anl-preset" className="mb-1 flex items-center gap-1 text-xs font-medium text-muted">
          <Calendar className="size-3.5" aria-hidden="true" />
          Date range
        </label>
        <NativeSelect
          id="anl-preset"
          name="preset"
          value={range.preset}
          onChange={(event) => {
            const preset = DATE_PRESETS.find((p) => p.key === event.target.value);
            if (!preset?.days) setRange({ ...range, preset: "custom" });
            else setRange({ preset: preset.key, from: shiftCalendarDay(today, 1 - preset.days), to: today });
          }}
          className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
        >
          {DATE_PRESETS.map((p) => (
            <option key={p.key} value={p.key}>
              {p.label}
            </option>
          ))}
        </NativeSelect>
      </div>

      <div>
        <label htmlFor="anl-from" className="mb-1 block text-xs font-medium text-muted">
          From
        </label>
        <input
          id="anl-from"
          name="from"
          type="date"
          value={range.from}
          required
          onChange={(event) => setRange({ ...range, preset: "custom", from: event.target.value })}
          className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
        />
      </div>

      <div>
        <label htmlFor="anl-to" className="mb-1 block text-xs font-medium text-muted">
          To
        </label>
        <input
          id="anl-to"
          name="to"
          min={range.from}
          type="date"
          value={range.to}
          required
          onChange={(event) => setRange({ ...range, preset: "custom", to: event.target.value })}
          className="w-full rounded-[var(--radius-sm)] border border-line-strong bg-bg px-2.5 py-1.5 text-sm text-fg"
        />
      </div>
    </>
  );
}
