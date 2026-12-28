import { expect, it } from "vitest";
import { emailConnection } from "../../src/app/(admin)/settings/archway/[page]/connection-sections.ts";

it("puts SMTP credentials together and keeps every other setting reachable", () => {
  const fields = ["provider", "from", "smtpHost", "smtpPort", "smtpSecurity", "smtpUser", "smtpPassword", "sesWebhookSecret"]
    .map(name => ({ name: "email." + name, label: name, input: "text" as const }));
  const result = emailConnection(fields);
  expect(result.main.map(field => field.label)).toEqual(["provider", "smtpHost", "smtpPort", "smtpUser"]);
  expect(result.credentials.map(field => field.label)).toEqual(["smtpPassword", "smtpSecurity"]);
  expect(result.extra.map(field => field.label)).toEqual(["from", "sesWebhookSecret"]);
});

it("orders server event providers while keeping unknown providers", async () => {
  const { eventDestinations } = await import("../../src/app/(admin)/settings/archway/[page]/connection-sections.ts");
  const sections = ["Google Analytics 4", "Meta Conversions API", "TikTok Events API", "Segment", "Other"].map(title => ({ title, fields: [] }));
  expect(eventDestinations(sections).map(s => s.title)).toEqual(["Google Analytics 4", "TikTok Events API", "Meta Conversions API", "Segment", "Other"]);
});
