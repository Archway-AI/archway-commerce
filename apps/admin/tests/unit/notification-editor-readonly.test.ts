// Custom notification email content is off in the engine (it refuses a body), so the editor shows the body read-only with a short note,
// and never sends a body when it saves, previews or sends a test email.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { SaveBar } from "../../src/components/save-bar.tsx";
import { Button } from "@archwayai/ui/ui";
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
  useRef: (current: unknown) => ({ current }),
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

it.each([200, 204])("shows the body read-only and saves only the subject with a %i response", async status => {
  const sent: unknown[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_path: string, init?: RequestInit) => {
    if (init?.body) sent.push(JSON.parse(String(init.body)));
    if (init?.body && status === 204) return new Response(null, { status });
    return Response.json({ ...detail, notification: { ...view, subject: "Thanks" } });
  }));
  const first = render();
  const markup = renderToStaticMarkup(first);
  expect(markup.split("For developers")[0]).toContain("The default HTML template is read-only.");
  expect(markup.split("For developers")[0]).toContain("A custom body saved earlier is kept but not sent.");
  expect(markup).not.toContain("Available variables");
  expect(markup).not.toContain("Send this notification");
  expect(markup).toMatch(/Email subject.*Version history.*Preview with an example order/s);
  const textarea = find(first, (n) => n.type === "textarea")!;
  expect(textarea.props.readOnly).toBe(true);

  find(first, (n) => n.type === "input" && n.props.id === "notification-subject")!.props.onChange!({ target: { value: "Thanks" } });
  const dirty = render();
  const bar = find(dirty, n => n.type === SaveBar)!;
  const save = find(SaveBar(bar.props as Parameters<typeof SaveBar>[0]), n => n.type === Button && n.props.children === "Save")!;
  await save.props.onClick!();
  expect(renderToStaticMarkup(render())).toContain("Notification template saved.");
  expect(sent.length).toBeGreaterThan(0);
  for (const body of sent) expect(body).not.toHaveProperty("body");
  expect(sent[0]).toMatchObject({ subject: "Thanks", expectedVersion: 2 });
});

it("names the default template in the warning and reset question", () => {
  hooks.render();
  const editor = NotificationEditor({ initialDetail: { ...detail, staffTestAddress: "staff@example.org", notification: { ...view, customized: true } }, initialPreview: null });
  const markup = renderToStaticMarkup(editor);
  expect(markup).toContain("This email no longer follows the default. Test emails go to staff@example.org.");
  expect(markup).toContain("Use defaults to restore it.");
  expect(markup).toMatch(/Default updates won.*t apply after you edit this email\./);
  expect(markup).toContain("Changes apply immediately.");
  expect(find(editor, el => el.type === ConfirmDialog && "title" in el.props && el.props.title === "Restore the default template?")).toBeDefined();
});

it("keeps the render error beside the draft and names the fallback preview", () => {
  hooks.render();
  const html = renderToStaticMarkup(NotificationEditor({ initialDetail: detail, initialPreview: {
    ok: false, code: "RENDER_ERROR", error: "Invalid expression", fallback: { subject: "Default subject", html: "<p>Default</p>", text: "Default" },
  } }));
  expect(html).toMatch(/Preview uses the default email.*Invalid expression.*Delivery will use the default until the error is fixed.*Default subject/s);
  expect(html).not.toContain("Showing the default email");
});

it("links the earlier notification change without claiming submission", async () => {
  vi.stubGlobal("fetch", vi.fn()
    .mockResolvedValueOnce(Response.json({ status: "pending_approval", requestId: "r" }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ approval: { id: "r", status: "approved" } })));
  for (const value of ["First", "Second"]) {
    find(render(), n => n.props.id === "notification-subject")!.props.onChange!({ target: { value } });
    const bar = find(render(), n => n.type === SaveBar)!;
    await (bar.props as Parameters<typeof SaveBar>[0]).onSave();
  }
  const html = renderToStaticMarkup(render());
  expect(html).toMatch(/change was not sent/i);
  expect(html).toContain("/approvals/r");
  expect(html).not.toMatch(/submitted|needs approval/i);
});

it("presents history as dated rows and exposes a fallback subject error next to the field", () => {
  hooks.render();
  const html = renderToStaticMarkup(NotificationEditor({ initialDetail: { ...detail,
    notification: { ...view, subject: "Your order {{ name" },
    versions: [{ id: "v1", version: 1, createdAt: "2026-12-18T14:02:00Z", action: "revert", changedBy: null, body: null, subject: null, enabled: true }],
  }, initialPreview: { ok: false, code: "RENDER_ERROR", error: "Variable not closed", fallback: { subject: "Default", html: "", text: "" } } }));
  expect(html).toContain("Reverted to default");
  expect(html).toContain("Close the variable.");
  expect(html).toContain('aria-invalid="true"');
  expect(html).not.toContain("View history (");
});
