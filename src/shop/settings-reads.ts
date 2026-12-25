// The read-only settings screens (Payments, Domains, Customer events) and the settings registry's reads, registered once from src/admin/routes.ts.
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { registerCustomerEventsRoutes } from "../collect/pixels-admin.ts";
import { registerDomainsRoutes } from "./domains-admin.ts";
import type { DomainsOptions } from "./domains-admin.ts";
import { registerPaymentsRoutes } from "./payments-admin.ts";
import type { LimiterFactory } from "../orders/rate-limit.ts";
import { registerPlatformTestRoutes } from "./platform-tests.ts";
import { registerSettingsPages } from "./settings-pages.ts";

export function registerSettingsReads(app: Hono, kit: AdminKit, limiter: LimiterFactory, domains?: DomainsOptions): void {
  registerPaymentsRoutes(app, kit);
  registerDomainsRoutes(app, kit, domains);
  registerCustomerEventsRoutes(app, kit);
  // The settings registry: the Settings index and each page's own settings.
  registerSettingsPages(app, kit);
  registerPlatformTestRoutes(app, kit, limiter);
}
