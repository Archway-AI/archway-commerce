import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { ReturnPolicyForm } from "../../src/app/(admin)/settings/return-policy-form.tsx";
import { setHeldScope } from "../../src/lib/held-request.ts";
import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { StaffManager } from "../../src/app/(admin)/users/staff-manager.tsx";
import { KeyManager } from "../../src/app/(admin)/keys/key-manager.tsx";
import { PersonAccess } from "../../src/app/(admin)/users/[id]/person-access.tsx";
import { AccessEditor } from "../../src/app/(admin)/users/access-editor.tsx";
import { SaveBar } from "../../src/components/save-bar.tsx";
import { GovernedFeedback } from "../../src/components/governed-notice.tsx";
import type { KeyRecord } from "../../src/lib/engine-types.ts";

const hooks = vi.hoisted(() => {
  const slots: unknown[] = [];
  let cursor = 0;
  return {
    reset() { slots.length = cursor = 0; },
    render() { cursor = 0; },
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (next: unknown) => {
        slots[index] = typeof next === "function" ? next(slots[index]) : next;
      }];
    },
  };
});
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(), useState: hooks.useState,
  useRef: (current: unknown) => hooks.useState({ current })[0],
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
afterEach(() => { hooks.reset(); setHeldScope(""); vi.unstubAllGlobals(); });

const records: KeyRecord[] = ["A", "B", "C", "D"].map(id => ({
  id, principalId: id, display: id, kind: "person", role: "staff", status: "active", scopes: [],
  keyPrefix: id === "B" ? "" : "prefix-A", expiresAt: null, revokedAt: null, createdAt: id === "A" ? "2026-01-01T12:30:10Z" : "2026-01-01T12:30:20Z", onBehalfOf: null,
}));
const staff = () => StaffManager({ records, currentPrincipalId: "owner", currentUserName: "Owner", currentUserRole: "owner", storeName: "Store" });
const keys = () => KeyManager({ keys: records.map(k => ({ ...k, kind: "agent" })), currentPrincipalId: "owner" });
type Props = {
  href?: string; onClick?: () => void; children?: ReactNode; actions?: ReactNode; "aria-label"?: string; confirmLabel?: string;
  onCheckedChange?: (checked: boolean) => void;
  onChange?: (event: { target: { value?: string; checked?: boolean } }) => void;
  onSubmit?: (event: { preventDefault(): void }) => Promise<void>;
  onConfirm?: () => void; onSave?: () => void; feedback?: { message: string; requestId?: string };
};
function controls(render: () => ReactNode) {
  hooks.render();
  const nodes = Array.from(walk(render()));
  function* walk(node: ReactNode): Generator<{ type: unknown; props: Props }> {
    if (!isValidElement<Props>(node)) return;
    yield node;
    for (const child of Children.toArray([node.props.actions, node.props.children])) yield* walk(child);
  }
  return {
    text: nodes.flatMap(n => Children.toArray(n.props.children)).filter(c => typeof c === "string").join(" "),
    approval: nodes.find(n => n.props.href === "/approvals/r"),
    single: nodes.find(n => ["Remove access", "Revoke access", "Revoke"].includes(n.props.confirmLabel ?? ""))?.props.onConfirm,
    field: (label: string) => nodes.find(n => n.props["aria-label"] === label)!.props,
    forms: nodes.filter(n => n.type === "form").map(n => n.props),
    confirm: nodes.find(n => n.props.confirmLabel === "Revoke access")?.props.onConfirm,
    pendingId: nodes.find(n => n.type === GovernedFeedback && n.props.feedback?.requestId)?.props.feedback?.requestId,
    message: nodes.find(n => n.type === GovernedFeedback && n.props.feedback)?.props.feedback?.message,
    component: (type: unknown) => nodes.find(n => n.type === type)!.props,
    link: nodes.find(n => n.props.children === "People and access"),
    revoke: nodes.find(n => n.type === "button" && Children.toArray(n.props.children).join("") === "Revoke key for Night shift"),
  };
}
const event = { preventDefault() {} };

it.each([["Full name", staff], ["Name", keys]] as const)("explains a lost key for %s without revoking it", async (field, render) => {
  const fetch = vi.fn().mockRejectedValueOnce(new Error("Lost")).mockResolvedValueOnce(Response.json({ id: "new" }));
  vi.stubGlobal("fetch", fetch);
  controls(render).field(field).onChange!({ target: { value: "Night shift" } });
  for (let i = 0; i < 2; i++) await controls(render).forms.at(-1)!.onSubmit!(event);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1]).toEqual([fetch.mock.calls[0]![0], expect.objectContaining({
    body: fetch.mock.calls[0]![1].body, headers: fetch.mock.calls[0]![1].headers,
  })]);
  expect(controls(render).message).toMatch(/key.*Night shift.*cannot be shown again.*revoke.*new/i);
  expect(controls(render).revoke).toBeDefined();
});

it("links to People and access by name", () => {
  expect(controls(keys).link).toBeDefined();
});

it.each(["access", "revoke"])("counts bulk %s outcomes separately and replays pending requests on repeat", async action => {
  setHeldScope("bulk-" + action);
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url === "/api/admin/approvals/r") return Response.json({ approval: { id: "r", status: "pending" } });
    expect(init.headers).toBeDefined();
    if (url.endsWith("/A/" + action)) return Response.json({ status: "pending_approval", requestId: "r" }, { status: 202 });
    if (url.endsWith("/D/" + action)) return Response.json({ error: "Refused" }, { status: 403 });
    const changed = url.endsWith("/B/" + action);
    return Response.json(action === "access" ? { changed } : { revoked: Number(changed) });
  });
  vi.stubGlobal("fetch", fetch);
  for (let i = 0; i < 2; i++) {
    controls(staff).field("Select all active staff").onCheckedChange!(true);
    const view = controls(staff);
    if (action === "access") await view.forms[0]!.onSubmit!(event);
    else view.confirm!();
    await vi.waitFor(() => expect(controls(staff).message).toMatch(/1 done \(B\).*1 awaiting approval.*1 unchanged.*1 failed \(D\)/i));
  }
  const attempts = fetch.mock.calls.filter(([url]) => url.endsWith("/A/" + action));
  expect(attempts).toHaveLength(2);
  expect(attempts[1]![1].headers).toEqual(attempts[0]![1].headers);
  expect(fetch.mock.calls.filter(([url]) => url.endsWith("/D/" + action))).toHaveLength(2);
});

it("names the saved role after a change of access", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ changed: true }));
  const person = () => PersonAccess({ person: records[0]!, protectedReason: "" });
  const editor = controls(person).component(AccessEditor) as unknown as Parameters<typeof AccessEditor>[0];
  expect(editor.detail).toBe(true);
  editor.onChange("catalog_manager", []);
  controls(person).component(SaveBar).onSave!();
  await vi.waitFor(() => expect(controls(person).message).toContain("Catalog manager"));
});

const waiting = () => Response.json({ status: "pending_approval", requestId: "r" }, { status: 202 });

it.each([staff, keys])("distinguishes credentials and keeps the lost key action while approval is pending", async render => {
  setHeldScope(render.name);
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ id: "new" })).mockResolvedValueOnce(waiting());
  vi.stubGlobal("fetch", fetch);
  const view = controls(render);
  expect.soft(view.text).toContain("prefix-A");
  expect.soft(view.text).toContain("Created 2026-01-01");
  expect.soft(view.text).toContain("12:30:10");
  expect.soft(view.text).toContain("12:30:20");
  view.field(render === staff ? "Full name" : "Name").onChange!({ target: { value: "Night shift" } });
  await controls(render).forms.at(-1)!.onSubmit!(event);
  controls(render).revoke!.props.onClick!();
  controls(render).single!();
  await vi.waitFor(() => expect(controls(render).pendingId).toBe("r"));
  expect(controls(render).revoke).toBeDefined();
  expect(controls(render).text).toContain("cannot be shown again");
  expect(fetch.mock.calls[1]![0]).toBe("/api/admin/keys/new/revoke");
});

it("links a pending bulk revoke, replays it on the person page and releases it after execution", async () => {
  setHeldScope("bulk");
  const fetch = vi.fn().mockResolvedValueOnce(waiting()).mockResolvedValueOnce(Response.json({ approval: { id: "r", status: "approved" } }))
    .mockResolvedValueOnce(Response.json({ revoked: 1 }))
    .mockResolvedValueOnce(Response.json({ revoked: 0 }));
  vi.stubGlobal("fetch", fetch);
  controls(staff).field("Select A").onCheckedChange!(true);
  controls(staff).confirm!();
  await vi.waitFor(() => expect(controls(staff).message).toContain("awaiting approval"));
  expect.soft(controls(staff).message).not.toMatch(/\b0 /);
  expect.soft(controls(staff).approval).toBeDefined();
  hooks.reset();
  const person = () => PersonAccess({ person: records[0]!, protectedReason: "" });
  controls(person).single!();
  await vi.waitFor(() => expect(controls(person).message).toBe("Access removed."));
  controls(person).single!();
  await vi.waitFor(() => expect(controls(person).message).toBe("No credentials removed."));
  expect(fetch.mock.calls[2]![1].headers).toEqual(fetch.mock.calls[0]![1].headers);
  expect(fetch.mock.calls[3]![1].headers).not.toEqual(fetch.mock.calls[2]![1].headers);
});

it("links earlier requests without counting unsent bulk edits as awaiting approval", async () => {
  setHeldScope("bulk-other");
  const fetch = vi.fn().mockResolvedValueOnce(waiting())
    .mockResolvedValueOnce(Response.json({ approval: { id: "r", status: "outcome_unknown" } }));
  vi.stubGlobal("fetch", fetch);
  const person = () => PersonAccess({ person: records[0]!, protectedReason: "" });
  const editor = controls(person).component(AccessEditor) as unknown as Parameters<typeof AccessEditor>[0];
  editor.onChange("catalog_manager", []);
  controls(person).component(SaveBar).onSave!();
  await vi.waitFor(() => expect(controls(person).pendingId).toBe("r"));
  hooks.reset();
  controls(staff).field("Select A").onCheckedChange!(true);
  await controls(staff).forms[0]!.onSubmit!(event);
  expect(controls(staff).message).toMatch(/not sent/i);
  expect(controls(staff).message).not.toMatch(/awaiting approval|could not check/i);
  expect(controls(staff).approval).toBeDefined();
  expect(fetch).toHaveBeenCalledTimes(2);
});

function competingChanges(scope: string) {
  setHeldScope(scope);
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(waiting())
    .mockResolvedValueOnce(Response.json({ approval: { id: "r", status: "approved" } })));
}

function expectEarlierRequest(render: () => ReactNode) {
  const feedback = controls(render).component(GovernedFeedback).feedback as Parameters<typeof GovernedFeedback>[0]["feedback"];
  const html = renderToStaticMarkup(createElement(GovernedFeedback, { feedback }));
  expect(html).toMatch(/not sent/i);
  expect(html).toContain("/approvals/r");
  expect(html).not.toMatch(/submitted|needs approval/i);
}

it.each([["Full name", staff], ["Name", keys]] as const)("shows an earlier request for an unsent %s", async (field, render) => {
  competingChanges(field);
  for (const value of ["One", "Two"]) {
    controls(render).field(field).onChange!({ target: { value } });
    await controls(render).forms.at(-1)!.onSubmit!(event);
  }
  expectEarlierRequest(render);
});

it("does not claim a different access edit was submitted", async () => {
  competingChanges("person");
  const person = () => PersonAccess({ person: records[0]!, protectedReason: "" });
  for (const role of ["catalog_manager", "support_readonly"] as const) {
    const editor = controls(person).component(AccessEditor) as unknown as Parameters<typeof AccessEditor>[0];
    editor.onChange(role, []);
    controls(person).component(SaveBar).onSave!();
    await vi.waitFor(() => expect(controls(person).pendingId).toBe("r"));
  }
  await vi.waitFor(() => expectEarlierRequest(person));
});

it("links the earlier return rules without claiming submission", async () => {
  competingChanges("rules");
  const rules = () => ReturnPolicyForm({ currency: "USD", initialPolicy: {
    returnWindowDays: 30, finalSaleTags: [], restockingFeePercent: 0, freeReturnShipping: true,
    returnShippingFeeMinor: "0", effectiveReturnShippingFeeMinor: "0", allowExchanges: false, updatedAt: null, version: 1,
  } });
  for (const value of ["15", "20"]) {
    controls(rules).component("input").onChange!({ target: { value } });
    await controls(rules).forms[0]!.onSubmit!(event);
  }
  expect(controls(rules).text).toMatch(/not sent/i);
  expect(controls(rules).text).not.toMatch(/submitted/i);
  expect(controls(rules).approval).toBeDefined();
});

it("identifies the staff member in the one-time key title", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ id: "new", key: "example" })));
  controls(staff).field("Full name").onChange!({ target: { value: "Ada" } });
  await controls(staff).forms.at(-1)!.onSubmit!(event);
  expect(controls(staff).text).toContain("Ada's sign-in key");
  expect(controls(staff).text).toContain("Copy key");
  expect(controls(staff).text).toContain("I have copied it");
});
