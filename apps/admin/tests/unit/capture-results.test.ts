import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { CaptureResults, captureReport } from "../../src/components/capture-results.tsx";
import type { Answer } from "../../src/lib/action-outcome.ts";

const items = [
  { id: "internal-a", linkValue: "20460" }, { id: "internal-b", linkValue: "20461" },
  { id: "internal-c", linkValue: "20462" }, { id: "internal-d", linkValue: "20463" },
];
const accepted: Answer = {
  ok: true, status: 200, data: { order: { id: "internal-a", totals: { totalMinor: 14600 } } },
  pending: null, error: null,
};
const pending: Answer = {
  ok: true, status: 202, data: { status: "pending_approval", requestId: "example-approval" },
  pending: { requestId: "example-approval", reason: "Owner review" }, error: null,
};
// A 409 from the capture route as the Admin client receives it: src/http/errors.ts builds `error` and `userErrors`, with no `code`.
const conflict = (error: string): Answer => ({
  ok: false, status: 409, data: { error, userErrors: [{ field: null, message: error, code: "INVALID" }] }, pending: null, error,
});
const declined = conflict("Authorization expired");
const render = (report: ReturnType<typeof captureReport>) => renderToStaticMarkup(createElement(CaptureResults, { report, approverHint: "Check who can approve." }));
const renderOne = (reply: Answer) => render(captureReport("staff", items.slice(0, 1), [reply]));

it("shows all replies in order and warns against repeating a mixed batch", () => {
  const report = captureReport("staff", items.slice(0, 3), [accepted, pending, declined]);
  const html = render(report);
  expect(html).toMatch(/Order #20460.*Request accepted.*Order #20461.*Awaiting approval.*Order #20462.*Request declined.*Authorization expired/);
  expect(html).toContain("1 accepted reply for 3 orders");
  expect(html).toContain("could charge a customer twice");
  expect(html).toContain("do not confirm amounts or settlement");
  expect(html).toContain('role="alert"');
  expect(html).not.toMatch(/internal-|14600|146\.00|Payment captured|<button/);
  expect(html).toMatch(/Order #20461.*href="\/approvals\/example-approval".*Order #20462/);
  expect(html.match(/<a /g)).toHaveLength(1);
});

it("separates a lost reply from later orders the stopped loop did not attempt", () => {
  const report = captureReport("staff", items, [accepted, pending]);
  expect(report.rows.map(r => r.result)).toEqual(["accepted", "pending", "lost", "skipped"]);
  expect(render(report)).toMatch(/Order #20462.*Unconfirmed · No response.*Order #20463.*Not attempted/);
  expect(captureReport("staff", items, []).rows.map(r => r.result)).toEqual(["lost", "skipped", "skipped", "skipped"]);
});

it("keeps the approval notice and approval link for a completed batch", () => {
  const html = render(captureReport("staff", items.slice(0, 2), [accepted, pending]));
  expect(html).toContain('href="/approvals/example-approval"');
  expect(html).toContain("Needs approval");
  expect(html).toContain("Awaiting approval");
  expect(html).not.toContain("Payment captured");
});

it("treats missing, mismatched, unreadable and unresolved replies as unconfirmed", () => {
  const unknown: Answer[] = [
    { ...accepted, data: { order: { id: "unrelated" } } },
    { ...accepted, data: null }, { ...accepted, status: 202 },
    { ...declined, status: 409, error: "in_progress" },
    { ...declined, status: 409, error: "idempotency_conflict" },
    { ...declined, status: 409, error: "executed_by_base" },
    ...[401, 403, 408, 429, 503].map(status => ({ ...declined, status, error: null })),
  ];
  for (const reply of unknown) {
    expect(captureReport("staff", items.slice(0, 1), [reply]).rows[0]?.result).toBe("unknown");
  }
});

it("shows the engine's pending reconciliation reply as unconfirmed and warns against a repeat", () => {
  // awaitingConfirmation() in src/orders/capture.ts: a provider timeout, or a capture the provider is still processing.
  const html = renderOne(conflict("Authorization operation pending reconciliation"));
  expect(html).toMatch(/Order #20460.*Unconfirmed.*Authorization operation pending reconciliation/);
  expect(html).toContain("Check each order and its approvals before trying again. You could charge a customer twice.");
  expect(html).toContain('role="alert"');
  expect(html).not.toMatch(/Request declined|Request accepted/);
});

it("says declined for each refusal the engine makes before it sends the capture", () => {
  for (const sentence of [
    "Authorization expired",
    "Order is on hold",
    "Fulfillment is on hold",
    "Invalid capture amount",
    "Stripe Tax requires full capture",
    "Cannot release the remainder with this route or tax allocation",
    "Partial capture requires a documented order reduction",
    "Capture and held gift tender must cover the payable balance",
    "DDP quote requires review",
  ]) {
    expect(renderOne(conflict(sentence))).toMatch(new RegExp(`Order #20460.*Request declined.*${sentence}`));
  }
});

it("does not say declined when a refusal can follow a sent, open or completed capture", () => {
  for (const sentence of [
    "Authorization operation declined",
    "Authorization operation in progress",
    "Authorization result needs review",
    "Authorization already settled",
    "Different authorization operation pending",
    "Order is not available for authorization settlement",
    "Authorization ledger mismatch",
    "Missing manual authorization route",
    "Original authorization gateway unavailable",
    "Capture amount mismatch",
    "The database refused the change",
  ]) {
    const html = renderOne(conflict(sentence));
    expect(html).toContain("Unconfirmed");
    expect(html).not.toContain("Request declined");
  }
});

it("shows a timeout or an unreadable reply as unconfirmed", () => {
  const replies: Answer[] = [
    // The Admin proxy's answer when the engine does not reply in time.
    { ok: false, status: 503, data: { error: "Commerce engine is unreachable." }, pending: null, error: "Commerce engine is unreachable." },
    // The proxy's answer when it cannot read the engine's body.
    { ok: false, status: 409, data: { error: "Engine returned HTTP 409" }, pending: null, error: "Engine returned HTTP 409" },
    // The browser's answer when it cannot read the proxy's body.
    { ok: false, status: 409, data: null, pending: null, error: "Request failed (409)" },
  ];
  for (const reply of replies) {
    const html = renderOne(reply);
    expect(html).toContain("Unconfirmed");
    expect(html).toContain("Check each order and its approvals before trying again.");
    expect(html).not.toMatch(/Request declined|Request accepted/);
  }
});

it("shows a reply whose data code is outcome_unknown as unconfirmed", () => {
  // Without the code the first reply reads as accepted and the second as declined.
  for (const reply of [
    { ...accepted, data: { order: { id: "internal-a" }, code: "outcome_unknown" } },
    { ...declined, data: { ...(declined.data as object), code: "outcome_unknown" } },
  ]) {
    const html = renderOne(reply);
    expect(html).toMatch(/Order #20460.*Unconfirmed/);
    expect(html).not.toMatch(/Request declined|Request accepted/);
  }
});

it.each([
  [400, "Invalid request"],
  [404, "Order not found"],
  [422, "No authorization remaining."],
])("shows a %i reply as unconfirmed, also with a sentence that declines at 409", (status, sentence) => {
  for (const error of [sentence, "Authorization expired"]) {
    const html = renderOne({ ...conflict(error), status });
    expect(html).toContain("Unconfirmed");
    expect(html).not.toContain("Request declined");
  }
});

it("uses only the selected order numbers and escapes the original warning", () => {
  const report = captureReport("staff", [{ id: "private-id" }, { id: "private-id2", linkValue: "undefined" }], [
    { ...declined, error: "Check <order> first" }, declined,
  ]);
  const html = render(report);
  expect(html).toContain("Order number unavailable (row 1)");
  expect(html).toContain("Order number unavailable (row 2)");
  expect(html).toContain("Check &lt;order&gt; first");
  expect(html).not.toMatch(/private-id|#undefined|<order>/);
});

it("keeps each matching approval beside its order through a decline and a lost reply", () => {
  const other: Answer = {
    ...pending, data: { status: "pending_approval", requestId: "second_2" },
    pending: { requestId: "second_2", reason: "Awaiting approval" },
  };
  const html = render(captureReport("staff", items, [pending, declined, other]));
  const rows = html.split("<li ").slice(1);
  expect(rows).toHaveLength(4);
  expect(rows[0]).toMatch(/Order #20460.*href="\/approvals\/example-approval".*for order #20460/);
  expect(rows[1]).toContain("Authorization expired");
  expect(rows[2]).toMatch(/Order #20462.*href="\/approvals\/second_2".*for order #20462/);
  expect(rows[3]).toContain("Unconfirmed · No response");
  expect(html.match(/<a /g)).toHaveLength(2);
  expect(html).not.toMatch(/<button|internal-|Payment captured/);
});

it("retains both pending destinations on a complete batch", () => {
  const other = {
    ...pending, data: { status: "pending_approval", requestId: "next" },
    pending: { requestId: "next", reason: "Awaiting approval" },
  };
  const html = render(captureReport("staff", items.slice(0, 2), [pending, other]));
  expect(html.match(/<a /g)).toHaveLength(2);
  expect(html).toContain('href="/approvals/next"');
  expect(html).toContain('href="/approvals/example-approval"');
});

it("does not infer an approval URL from missing, malformed or contradictory IDs", () => {
  const invalid: Answer[] = [
    { ...pending, data: null },
    { ...pending, data: { status: "pending_approval", requestId: "other" } },
    { ...pending, requestId: "different" },
    ...["", "..", "a/b", "x?y", 123].map((id) => ({
      ...pending, data: { status: "pending_approval", requestId: id },
      pending: { requestId: String(id), reason: "Awaiting approval" },
    })),
  ];
  for (const reply of invalid) {
    const html = render(captureReport("staff", items.slice(0, 1), [reply]));
    expect(html).toContain("Awaiting approval");
    expect(html).toContain("Approval link unavailable");
    expect(html).not.toContain("href=");
  }
});
