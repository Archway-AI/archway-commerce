import type { ActionFeedback, callAdminApi } from "./governed-notice.tsx";

export type CustomerReply = { redacted?: boolean; alreadyRedacted?: boolean; invite?: { emailStatus?: string; emailQueued?: boolean } };

export function customerResult(inviting: boolean, reply: Awaited<ReturnType<typeof callAdminApi<CustomerReply>>>): ActionFeedback {
  if (reply.pending) return { kind: "pending", ...reply.pending };
  if (reply.status >= 400 && reply.status < 500) return { kind: "error", message: reply.error || "Request refused." };
  if (reply.ok && reply.status !== 202) {
    if (!inviting && reply.data?.redacted) return { kind: "ok", message: reply.data.alreadyRedacted ? "Already erased." : "Personal data erased." };
    const invite = reply.data?.invite;
    if (inviting && invite?.emailStatus === "queued" && invite.emailQueued) return { kind: "ok", message: "Invitation queued for email." };
    if (inviting && invite?.emailStatus === "not_configured") return { kind: "error", message: "Invitation created without email. Email delivery is not configured." };
  }
  return { kind: "unknown", message: inviting ? "Delivery unconfirmed. Check the invitation before sending another." : "Erasure unconfirmed. Check the customer before trying again." };
}
