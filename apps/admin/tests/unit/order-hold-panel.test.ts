import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { DocShim } from "./dom-shim.ts";
import { HoldPanel } from "../../src/app/(admin)/orders/[id]/order-panels.tsx";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));
vi.mock("@archwayai/ui/ui", async original => ({
  ...await original<typeof import("@archwayai/ui/ui")>(),
  SidePanel: ({ children, footer }: { children: ReactNode; footer: ReactNode }) => createElement("section", null, children, footer),
}));

it("explains the payment and release consequences before closing a hold", async () => {
  const document = new DocShim();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("document", document);
  const container = document.createElement("div");
  const root = createRoot(container as unknown as HTMLElement);
  try {
    await act(async () => root.render(createElement(HoldPanel, { orderId: "o", orderNumber: 1001, staffName: "Sam", captured: "$12.00" })));
    const trigger = container.descendants().find(n => n.tagName === "BUTTON" && n.textContent === "Review hold")!;
    await act(async () => Object.entries(trigger).find(([key]) => key.startsWith("__reactProps"))![1].onClick());
    for (const fact of ["Release hold", "does not refund a payment", "Cancel order and close hold", "confirmation email", "$12.00"]) expect(container.textContent).toContain(fact);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
