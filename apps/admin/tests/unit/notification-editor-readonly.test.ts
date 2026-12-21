// Custom notification email content is off in the engine (it refuses a body), so the editor shows the body read-only with a short note,
// and never sends a body when it saves, previews or sends a test email.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { NotificationEditor } from "../../src/app/(admin)/settings/notifications/[handle]/notification-editor.tsx";
import { ConfirmDialog } from "../../src/components/ui/dialog.tsx";
import type { NotificationDetailResponse, NotificationView } from "../../src/lib/engine-types.ts";

const hooks = vi.hoisted(() => {
  const state: unknown[] = [];
  let cursor = 0;
  return {
    render() { cursor = 0; },
    reset() { state.length = 0; },
    useState(value: unknown) {
      const index = cursor++;
      if (!(index in state)) state[index] = value;
      return [state[index], (next: unknown) => { state[index] = typeof next === "function" ? (next as (v: unknown) => unknown)(state[index]) : next; }];
    },
  };
});
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: hooks.useState,
  useCallback: (fn: unknown) => fn,
  useEffect: () => {},
  useRef: () => ({ current: null }),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }), usePathname: () => "/settings/notifications/order_confirmation" }));

type Props = { children?: ReactNode; id?: string; readOnly?: boolean; onClick?: () => Promise<void> | void; onChange?: (e: { target: { value: string } }) => void };
function find(node: ReactNode, match: (el: ReactElement<Props>) => boolean): ReactElement<Props> | undefined {
  if (!isValidElement<Props>(node)) return;
  if (match(node)) return node;
  for (const child of Children.toArray(node.props.children)) {
    const found = find(child, match);
    if (found) return found;
  }
}

const view: NotificationView = {
  handle: "order_confirmation", title: "Order confirmation", description: "Sent after an order.", category: "customer", group: "Orders",
  topic: "orders/create", canDisable: false, enabled: true, customized: false, subject: "Order {{ name }} confirmed", body: "<p>default</p>",
  bodyEditable: false, customBodyKept: true, defaultSubject: "Order {{ name }} confirmed", defaultBody: "<p>default</p>", variables: [],
  version: 2, updatedAt: null, updatedBy: null, recentOpsNotice: null,
};
const detail: NotificationDetailResponse = { notification: view, versions: [], opsNotices: [], staffTestAddress: null };
const render = () => { hooks.render(); return NotificationEditor({ initialDetail: detail, initialPreview: null }); };

afterEach(() => { hooks.reset(); vi.unstubAllGlobals(); });

it("disables the revert confirmation while the request is pending", async () => {
  const request = vi.fn(async () => Response.json({ error: "Try again" }, { status: 422 }));
  vi.stubGlobal("fetch", request);
  const confirm = () => {
    const dialog = find(render(), (el) => el.type === ConfirmDialog)!;
    const props = dialog.props as Parameters<typeof ConfirmDialog>[0];
    return find(ConfirmDialog(props), (el) => el.props.onClick === props.onConfirm)!.props;
  };
  const pending = confirm().onClick!();
  expect(confirm()).toHaveProperty("disabled", true);
  await pending;
  expect(confirm()).toHaveProperty("disabled", false);
  expect(request).toHaveBeenCalledTimes(1);
});

it("shows the body read-only with a note, and saves the subject without a body", async () => {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.body) sent.push(JSON.parse(String(init.body)));
    return Response.json({ notification: { ...view, subject: "Thanks" } });
  }));
  const first = render();
  const markup = renderToStaticMarkup(first);
  expect(markup).toContain("Editing the email content is not available yet");
  expect(markup).toContain("A custom body saved earlier is kept but not sent.");
  expect(markup).not.toContain("Available variables");
  const textarea = find(first, (n) => n.type === "textarea")!;
  expect(textarea.props.readOnly).toBe(true);

  find(first, (n) => n.type === "input" && n.props.id === "notification-subject")!.props.onChange!({ target: { value: "Thanks" } });
  const dirty = render();
  const save = find(dirty, (n) => n.type === "button" && Children.toArray(n.props.children).join("") === "Save")!;
  await save.props.onClick!();
  expect(sent.length).toBeGreaterThan(0);
  for (const body of sent) expect(body).not.toHaveProperty("body");
  expect(sent[0]).toMatchObject({ subject: "Thanks", expectedVersion: 2 });
});
