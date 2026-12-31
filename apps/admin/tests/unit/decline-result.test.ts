import { Children, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ReturnActions } from "../../src/app/(admin)/returns/[id]/return-actions.tsx";
import type { ReturnView } from "../../src/lib/engine-types.ts";

let submit: (event: { preventDefault(): void }) => Promise<void>;
let message: string;
vi.mock("@archwayai/ui/ui", async original => ({
  ...await original<typeof import("@archwayai/ui/ui")>(),
  Dialog: ({ children }: { children: ReactNode }) => children,
  DialogContent: ({ children }: { children: ReactNode }) => {
    Children.forEach(children, child => {
      if (isValidElement<{ onSubmit: typeof submit }>(child) && child.type === "form") submit = child.props.onSubmit;
    });
    return null;
  },
}));
vi.mock("../../src/components/use-governed-action.ts", () => ({
  useGovernedAction: () => ({
    feedback: message && { kind: "ok", message },
    run: ({ ok }: { ok: string }) => { message = ok; },
  }),
}));

it("distinguishes a successful decline from delivery of the customer email", async () => {
  const render = () => renderToStaticMarkup(createElement(ReturnActions, {
    returnData: { id: "r", status: "REQUESTED", returnLineItems: [], financialSummary: { currency: "USD" } } as unknown as ReturnView,
    canCancel: false, balanceDueMinor: "0", refundableMinor: "0",
  }));
  expect(render()).toContain("Decline");
  await submit({ preventDefault() {} });
  expect(render()).toContain("Return request declined. Email delivery is not confirmed.");
});
