import { defineSchedule } from "eve/schedules";

export default defineSchedule({
  cron: "0 8 * * *",
  timezone: "UTC",
  content: "Use the daily-briefing skill. Report yesterday's UTC orders, net revenue, refunds and failed webhooks, plus current low stock and pending approvals. This is a read-only briefing.",
});
