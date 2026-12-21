import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GovernedFeedback } from "../../src/components/governed-notice.tsx";
import { APPROVER_HINT, canDecideApproval } from "../../src/lib/format.ts";

describe("approval-pending banner", () => {
  it("says who can approve and links to the request", () => {
    const out = renderToStaticMarkup(
      createElement(GovernedFeedback, { feedback: { kind: "pending", requestId: "0195aaaa-bbbb", reason: "Refund over the limit", level: 1 } }),
    );
    expect(out).toContain("Needs approval from an owner");
    expect(out).not.toContain("Refund over the limit");
    expect(out).toContain(APPROVER_HINT);
    expect(out).toContain('href="/approvals/0195aaaa-bbbb"');
  });

  it("matches the rule the approval screen enforces", () => {
    const req = { status: "pending", requester: { id: "me" } };
    expect(canDecideApproval({ id: "me", kind: "person", role: "owner" }, req).allowed).toBe(false);
    expect(canDecideApproval({ id: "peer", kind: "person", role: "staff" }, req).allowed).toBe(true);
    expect(canDecideApproval({ id: "bot", kind: "agent", role: "agent" }, req).allowed).toBe(false);
    expect(APPROVER_HINT).toMatch(/owner or staff/);
    expect(APPROVER_HINT).toMatch(/Agents cannot/);
  });
});

describe("an unknown outcome offers Start over only when the screen can say the held request is settled (LOOPFIX5)", () => {
  const unknown = { kind: "unknown", message: "We could not confirm whether the refund went through." } as const;

  it("shows no way out when none is given", () => {
    expect(renderToStaticMarkup(createElement(GovernedFeedback, { feedback: unknown }))).not.toContain("Start over");
  });

  it("shows the button inside the notice when one is given", () => {
    const out = renderToStaticMarkup(createElement(GovernedFeedback, { feedback: unknown, onStartOver: () => {} }));
    expect(out).toContain('data-testid="outcome-unknown"');
    expect(out).toContain("Start over");
    expect(out).toContain('data-testid="start-over"');
  });

  it("never puts it on another kind of notice", () => {
    expect(renderToStaticMarkup(createElement(GovernedFeedback, { feedback: { kind: "ok", message: "Done." }, onStartOver: () => {} }))).not.toContain("Start over");
  });
});
