import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { AdminShell, type AdminShellClientProps } from "../../src/components/admin-shell.tsx";

vi.mock("next/navigation", () => ({
  usePathname: () => "/products",
  useSearchParams: () => new URLSearchParams(),
}));

const sidebar = vi.hoisted(() => ({ hydrated: false, viewport: "desktop", rail: false, overlayOpen: false }));
vi.mock("@archwayai/ui/shell", async (original) => ({
  ...await original<typeof import("@archwayai/ui/shell")>(),
  useSidebar: () => sidebar,
}));

function renderShell() {
  const props: AdminShellClientProps = {
    hasSettings: true,
    principal: { name: "Staff", email: "Store" },
    orgs: [],
    nav: [],
    signOutAction: "/sign-out",
    children: null,
  };
  return renderToStaticMarkup(createElement(AdminShell, props));
}

test("the initial shell preserves the pre-paint preference and uses a full mobile drawer after hydration", () => {
  const server = renderShell();
  expect(server).not.toContain("data-rail=");
  Object.assign(sidebar, { viewport: "mobile", rail: true });
  expect(renderShell()).toBe(server);
  sidebar.hydrated = true;
  expect(renderShell()).toContain('data-rail="false"');
  sidebar.viewport = "desktop";
  expect(renderShell()).toContain('data-rail="true"');
});
