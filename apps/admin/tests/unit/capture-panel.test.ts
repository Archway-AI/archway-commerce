// The single-order capture panel says "refused" or "captured" only when the engine's answer proves it.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { AuthorizationPanel } from "../../src/app/(admin)/orders/[id]/authorization-panel.tsx";
import { GovernedFeedback } from "../../src/components/governed-notice.tsx";

const hooks = vi.hoisted(() => {
  const state: unknown[] = [];
  let cursor = 0;
  const useState = (value: unknown) => {
    const index = cursor++;
    if (!(index in state)) state[index] = value;
    return [state[index], (next: unknown) => { state[index] = next; }];
  };
  return {
    render() { cursor = 0; },
    reset() { state.length = 0; },
    useState,
    useRef: (current: unknown) => useState({ current })[0],
  };
});
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: hooks.useState,
  useRef: hooks.useRef,
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));

type Props = { children?: ReactNode; disabled?: boolean; onClick?: () => void; "data-archway-action"?: string; "data-testid"?: string };

function find(node: ReactNode, match: (el: ReactElement<Props>) => boolean): ReactElement<Props> | undefined {
  if (!isValidElement<Props>(node)) return;
  if (match(node)) return node;
  for (const child of Children.toArray(node.props.children)) {
    const found = find(child, match);
    if (found) return found;
  }
}

/** Opens the panel on Capture. `press` confirms once, waits for the answer and returns what the panel shows. `press.startOver` presses "Start over". */
function openCapture(orderId: string) {
  const draw = () => {
    hooks.render();
    return AuthorizationPanel({ orderId, amount: "$12.34", expiresAt: null, onFulfill: false, readOnly: false, held: false });
  };
  find(draw(), (el) => el.props.children === "Capture payment")!.props.onClick!();
  const confirm = () => find(draw(), (el) => el.props["data-archway-action"] === "cm.orders.capture")!.props;
  const press = async () => {
    confirm().onClick!();
    await vi.waitFor(() => expect(confirm().disabled).toBe(false));
    return renderToStaticMarkup(draw());
  };
  const startOver = () => {
    const notice = find(draw(), (el) => el.type === (GovernedFeedback as unknown))!.props as unknown as Parameters<typeof GovernedFeedback>[0];
    find(GovernedFeedback(notice), (el) => el.props["data-testid"] === "start-over")!.props.onClick!();
  };
  return Object.assign(press, { startOver });
}

/** The engine's answers in turn, as the browser receives them. Returns the Idempotency-Key of every request. */
function engine(...replies: (() => Response)[]) {
  const keys: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
    keys.push((init.headers as Record<string, string>)["idempotency-key"]!);
    return replies.shift()!();
  }));
  return keys;
}

const named = { "x-governance-request": "example-request" };
// src/http/errors.ts fromEntries: a 409 carries `error` and `userErrors`, and no `code`.
const conflict = (error: string) => () => Response.json({ error, userErrors: [{ field: null, message: error, code: "INVALID" }] }, { status: 409, headers: named });
// src/governance/http.ts respond(), case "ended": `message` is the sentence of src/governance/failure.ts stored on the request, else "the request is <status>".
const ended = (error: string, message: string) => () => Response.json({ error, userErrors: [{ field: null, message, code: error.toUpperCase() }] }, { status: 409, headers: named });
const paid = (id: string) => () => Response.json({ order: { id, financialStatus: "paid" } }, { headers: named });
const unreadable = (status: number) => () => new Response("<html></html>", { status });

const unconfirmed = "We could not confirm whether the capture went through.";
const noRepeat = "If it is not there, press the button again: the same request is sent, so it cannot happen twice.";

afterEach(() => {
  hooks.reset();
  vi.unstubAllGlobals();
});

it("shows the engine's pending reconciliation reply as unconfirmed and sends the same request again", async () => {
  // awaitingConfirmation() in src/orders/capture.ts.
  const keys = engine(conflict("Authorization operation pending reconciliation"), paid("pending-order"));
  const press = openCapture("pending-order");
  const first = await press();
  expect(first).toContain(unconfirmed);
  expect(first).toContain(noRepeat);
  expect(first).not.toContain('role="alert"');
  expect(first).not.toContain("Start over");
  expect(await press()).toContain("Payment captured.");
  expect(keys[1]).toBe(keys[0]);
});

it.each([
  ["Authorization expired", conflict("Authorization expired"), "Authorization expired."],
  ["a rejected approval", ended("request_rejected", "the request is rejected"), "An approver rejected this request."],
])("shows a refusal made before the capture is sent: %s", async (name, reply, words) => {
  const keys = engine(reply, reply);
  const press = openCapture(`refused ${name}`);
  const html = await press();
  expect(html).toContain('role="alert"');
  expect(html).toContain(words);
  expect(html).not.toContain(unconfirmed);
  await press();
  expect(keys[1]).not.toBe(keys[0]);
});

it.each([
  ["a lost connection", () => { throw new TypeError("Connection lost"); }],
  ["an engine timeout", () => Response.json({ error: "Commerce engine is unreachable." }, { status: 503 })],
  ["an unreadable refusal status", unreadable(409)],
  ["an unreadable success status", unreadable(200)],
])("shows %s as unconfirmed", async (name, reply) => {
  engine(reply);
  const html = await openCapture(name)();
  expect(html).toContain(unconfirmed);
  expect(html).toContain(noRepeat);
  expect(html).not.toContain('role="alert"');
  expect(html).not.toContain("Payment captured.");
});

it("offers Start over, still unconfirmed, once the engine's request has ended without proof", async () => {
  const keys = engine(conflict("Authorization operation declined"), ended("request_failed", "The action conflicts with the current state of the shop."), paid("ended-order"));
  const press = openCapture("ended-order");
  expect(await press()).toContain(`Authorization operation declined. ${unconfirmed}`);
  const html = await press();
  expect(html).toContain("We could not confirm an earlier try of the capture. Reload the page to see what happened before you start again.");
  expect(html).toContain("Start over");
  expect(html).not.toContain('role="alert"');
  expect(keys[1]).toBe(keys[0]);
  press.startOver();
  expect(await press()).toContain("Payment captured.");
  expect(keys[2]).not.toBe(keys[1]);
});

// src/governance/staff-scopes.ts, mapped by src/http/errors.ts: a staff key without write_orders. No request is made, so none is named.
const lacksScope = "This staff key is limited to its granted scopes and lacks write_orders for cm.orders.capture.";
const forbidden = () => Response.json({ error: lacksScope, userErrors: [{ field: null, message: lacksScope, code: "MISSING_SCOPE" }], code: "missing_scope" }, { status: 403 });

it("shows a first permission refusal as a refusal, with its reason", async () => {
  engine(forbidden);
  const html = await openCapture("forbidden-order")();
  expect(html).toContain('role="alert"');
  expect(html).toContain(lacksScope);
  expect(html).not.toContain("could not confirm");
});

it("keeps the key when a permission refusal arrives while an approval waits", async () => {
  // src/governance/http.ts respond(), case "pending".
  const waiting = () => Response.json({ status: "pending_approval", requestId: "example-request", level: 1, reason: "Needs an approver" }, { status: 202, headers: named });
  const keys = engine(waiting, forbidden, paid("waiting-order"));
  const press = openCapture("waiting-order");
  expect(await press()).toContain("Needs approval");
  expect(await press()).not.toContain('role="alert"');
  await press();
  expect(keys[2]).toBe(keys[0]);
});
