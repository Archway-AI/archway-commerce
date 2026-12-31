import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { EvidenceForm } from "../../src/app/(admin)/finance/disputes/[disputeId]/evidence-form.tsx";
import type { FinanceDispute } from "../../src/lib/engine-types.ts";
import { DocShim, type NodeShim } from "./dom-shim.ts";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));
vi.mock("@/components/frame-page.tsx", () => ({ TitleSlot: ({ children }: { children: ReactNode }) => children }));
vi.mock("@archwayai/ui/ui", async importOriginal => ({
  ...await importOriginal<typeof import("@archwayai/ui/ui")>(),
  Disclosure: ({ summary, children, open }: { summary: string; children: ReactNode; open?: boolean }) =>
    createElement("details", { open }, createElement("summary", null, summary), children),
}));
vi.mock("@/components/save-bar.tsx", () => ({ LeaveGuard: () => null }));

let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function review(fetch: typeof globalThis.fetch, due: string | null = null) {
  const document = new DocShim();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("window", { document, HTMLIFrameElement: class {} });
  vi.stubGlobal("document", document);
  vi.stubGlobal("requestAnimationFrame", vi.fn());
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("FormData", class { get(name: string) { return name === "productDescription" ? "Desk" : ""; } });
  const store = new Map();
  vi.stubGlobal("sessionStorage", { getItem: store.get.bind(store), setItem: store.set.bind(store), removeItem: store.delete.bind(store) });
  const container = document.createElement("div");
  const dispute = { id: "case", paymentProvider: "stripe", evidenceDueBy: due } as FinanceDispute;
  function mount() {
    root = createRoot(container as unknown as HTMLElement);
    act(() => root.render(createElement(EvidenceForm, { dispute, storageKey: "case" })));
  }
  function props(node: NodeShim) {
    return Object.entries(node).find(([key]) => key.startsWith("__reactProps"))![1];
  }
  await act(async () => { mount(); });
  act(() => props(container.descendants().find(n => n.tagName === "FORM")!).onSubmit({ preventDefault() {} }));
  const button = (label: string) => props(container.descendants().find(n => n.tagName === "BUTTON" && n.textContent.startsWith(label))!);
  return { container, button, async reload() { act(() => root.unmount()); await act(async () => { mount(); }); } };
}

it("replays the identical request after a lost receipt and a reload", async () => {
  const receipts = new Map<string, string>();
  const post = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    const key = new Headers(init?.headers).get("idempotency-key")!;
    expect(key).toBeTruthy();
    if (!receipts.has(key)) {
      receipts.set(key, String(init?.body));
      return new Response(null, { status: 503 });
    }
    return Response.json({ evidenceSentOn: "2026-04-01T00:00:00Z" });
  });
  const { button, container, reload } = await review(post);
  await act(button("Confirm").onClick);
  expect(container.textContent).toContain("Trying again sends the same evidence.");
  await reload();
  const description = container.descendants().find(node => node.tagName === "TEXTAREA" && node.getAttribute("name") === "productDescription");
  expect((description as unknown as HTMLTextAreaElement).defaultValue).toBe("Desk");
  expect(container.textContent).not.toContain("Edit evidence");
  await act(button("Try again").onClick);
  expect(post).toHaveBeenCalledTimes(2);
  expect(post.mock.calls[1]![1]?.body).toEqual(post.mock.calls[0]![1]?.body);
  expect(receipts.size).toBe(1);
  expect(container.textContent).toContain("Evidence sent on");
});

it("shows a refusal without suggesting a send", async () => {
  const { button, container } = await review(async () => Response.json({ error: "Refused" }, { status: 403 }));
  await act(button("Confirm").onClick);
  expect(container.textContent).toContain("Refused");
  expect(container.textContent).not.toMatch(/may already|do not know|Trying again sends the same evidence./);
});

it("blocks confirmation at the deadline even for an earlier handler", async () => {
  vi.useFakeTimers();
  const post = vi.fn();
  const { button, container } = await review(post, new Date(Date.now() + 1000).toISOString());
  const send = button("Confirm").onClick;
  act(() => { vi.advanceTimersByTime(1001); });
  expect(button("Confirm").disabled).toBe(true);
  expect(container.textContent).toContain("deadline has passed");
  await act(send);
  expect(post).not.toHaveBeenCalled();
});

it("sends once on two immediate presses", async () => {
  const post = vi.fn(async () => new Response(null, { status: 503 }));
  const { button } = await review(post);
  const send = button("Confirm").onClick;
  await act(async () => { await Promise.all([send(), send()]); });
  expect(post).toHaveBeenCalledTimes(1);
});

it.each([401, 409, 429])("keeps the exact request when a retry is answered with %i", async (status) => {
  const answers = [503, status, 200];
  const post = vi.fn<typeof fetch>(async () => {
    const code = answers.shift()!;
    return Response.json(code === 200 ? { evidenceSentOn: "2026-04-01T00:00:00Z" } : { error: "Not now." }, { status: code });
  });
  const { button, container, reload } = await review(post);
  await act(button("Confirm").onClick);
  await act(button("Try again").onClick);
  expect(container.textContent).toContain("The retry was not accepted: ");
  expect(container.textContent).toContain("Edit evidence");
  await reload();
  await act(button("Try again").onClick);
  const requests = post.mock.calls.map(([, init]) => [new Headers(init?.headers).get("idempotency-key"), init?.body]);
  expect(requests[1]).toEqual(requests[0]);
  expect(requests[2]).toEqual(requests[0]);
  expect(container.textContent).toContain("Evidence sent on");
});

it("still replays an unclear submission after the deadline", async () => {
  vi.useFakeTimers();
  const answers = [503, 200];
  const post = vi.fn(async () => {
    const code = answers.shift()!;
    return Response.json(code === 200 ? { evidenceSentOn: "2026-04-01T00:00:00Z" } : {}, { status: code });
  });
  const { button, container } = await review(post, new Date(Date.now() + 1000).toISOString());
  await act(button("Confirm").onClick);
  act(() => { vi.advanceTimersByTime(1001); });
  expect(button("Try again").disabled).toBe(false);
  await act(button("Try again").onClick);
  expect(post).toHaveBeenCalledTimes(2);
  expect(container.textContent).toContain("Evidence sent on");
});
