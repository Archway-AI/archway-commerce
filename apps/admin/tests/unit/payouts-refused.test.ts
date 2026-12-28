import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { PayoutsSplitView } from "../../src/app/(admin)/finance/payouts/split-view.tsx";

vi.mock("next/navigation", () => ({ usePathname: () => "/finance/payouts", useSearchParams: () => new URLSearchParams(), useRouter: () => ({}) }));
vi.mock("../../src/lib/principal.ts", () => ({ requireServerSession: async () => ({}) }));
vi.mock("../../src/lib/shop-timezone.ts", () => ({ getShopTimezone: async () => "UTC" }));
vi.mock("../../src/lib/finance-reads.ts", () => ({ financeRead: async () => ({ kind: "forbidden" }) }));

it("shows the access refusal without a payout export link", async () => {
  const html = renderToStaticMarkup(await PayoutsSplitView({ params: {}, selectedId: null }));
  expect(html).toContain("Finance access required");
  expect(html).not.toContain("payouts/export.csv");
});
