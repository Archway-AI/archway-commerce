import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CustomReportBuilder } from "../../src/app/(admin)/reports/custom/custom-report-builder.tsx";
import { TimeSeriesChart } from "../../src/components/analytics-charts.tsx";

vi.mock("next/navigation", () => ({ useRouter: () => ({}), usePathname: () => "/reports/custom/new" }));

it("renders the report builder with a bounded row count and no export for an unsaved preview", () => {
  const html = renderToStaticMarkup(createElement(CustomReportBuilder, { fields: {
    datasets: [{ dataset: "sales", dated: true, dimensions: [], metrics: [{ key: "orders", label: "Orders", kind: "count" }] }],
    datePresets: ["last_30_days"], filterOps: [], limits: { dimensions: 3, metrics: 5, filters: 5, inValues: 10, rows: 500 },
  } }));
  expect(html).toContain("(1–500)");
  expect(html).toMatch(/type="number" min="1" max="500"/);
  expect(html).toContain("Orders");
  expect(html).not.toContain("run.csv");
});

it("presents negative sales without clipping the value at the chart baseline", () => {
  const render = (value: number) => renderToStaticMarkup(createElement(TimeSeriesChart, {
    title: "Sales", current: [{ label: "January", value }], formatValue: n => n + " EUR",
  }));
  expect(render(-50)).toContain("-50 EUR");
  expect(render(50)).toContain('data-slot="chart"');
});

it("labels the two periods separately and keeps signed comparison values", () => {
  const html = renderToStaticMarkup(createElement(TimeSeriesChart, {
    title: "Sales", current: [{ label: "March", value: 5 }],
    comparison: [{ label: "February", value: -1 }], comparisonLabel: "Previous month",
    formatValue: n => n + " EUR",
  }));
  expect(html).toMatch(/Selected period.*data-slot="chart".*Previous month.*-1 EUR/s);
});
