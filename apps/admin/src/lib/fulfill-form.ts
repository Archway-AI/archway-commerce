/** The body of POST /orders/:id/fulfillments for the Fulfill items dialog: tracking only when given, `lines` only for a partial shipment, and the customer notice as an explicit true or false. */
export function fulfillBody(form: { tracking: string; company: string; url?: string; notify: boolean; hasEmail: boolean; lines?: { orderLineId: string; quantity: number }[] | null }) {
  const tracking = form.tracking.trim();
  const company = form.company.trim();
  const url = (form.url ?? "").trim();
  return {
    ...(form.lines ? { lines: form.lines } : {}),
    ...(tracking ? { trackingNumber: tracking } : {}),
    ...(company ? { trackingCompany: company } : {}),
    ...(url ? { trackingUrl: url } : {}),
    // A notice goes to an address: with none on the order there is nothing to send, whatever the box says.
    notifyCustomer: form.notify && form.hasEmail,
  };
}
