export const textFields = {
  productDescription: "product_description", customerCommunication: "uncategorized_text",
  shippingCarrier: "shipping_carrier", shippingTrackingNumber: "shipping_tracking_number",
  shippingDate: "shipping_date", refundPolicyDisclosure: "refund_policy_disclosure",
  cancellationPolicyDisclosure: "cancellation_policy_disclosure", uncategorizedText: "uncategorized_text",
} as const;

const fileFields = ["receipt", "shipping_documentation", "customer_communication", "refund_policy",
  "cancellation_policy", "uncategorized_file", "service_documentation", "customer_signature"] as const;
const signatures = {
  "application/pdf": Buffer.from("%PDF-"),
  "image/png": Buffer.from("89504e470d0a1a0a", "hex"),
  "image/jpeg": Buffer.from("ffd8ff", "hex"),
};

export type Attachment = {
  field: typeof fileFields[number]; filename: string; mimeType: keyof typeof signatures; bytes: Uint8Array;
};
export type Evidence = Partial<Record<keyof typeof textFields, string>> & { attachments?: Attachment[] };
export type EvidenceWrite = Evidence & {
  disputeId: string;
  fileRefs?: string[];
  reconcile?: boolean;
  reconcileOnly?: boolean;
  dueBy?: Date | null;
  persistFile?: (operationKey: string, fileDigest: string, upload: () => Promise<string>) => Promise<string>;
};

export function evidenceFields(input: Evidence) {
  const fields: Record<string, string> = {};
  for (const key of Object.keys(textFields) as (keyof typeof textFields)[]) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== "string") throw new TypeError();
    if (!value.trim()) continue;
    const field = textFields[key];
    fields[field] = [fields[field], value.trim()].filter(Boolean).join("\n\n");
    if (fields[field].length > 20_000) throw new TypeError();
  }
  const date = fields.shipping_date;
  if (date && (!/^\d{4}-\d\d-\d\d$/.test(date) || new Date(date).toISOString().slice(0, 10) !== date)) throw new TypeError();
  const files = input.attachments ?? [];
  if (!Array.isArray(files) || files.length > 5 || new Set(files.map(f => f.field)).size !== files.length ||
    (!files.length && !Object.keys(fields).length) || Object.values(fields).join("").length > 150000) throw new TypeError();
  let total = 0;
  for (const { field, filename, mimeType, bytes } of files) {
    if (!fileFields.includes(field) || typeof filename !== "string" || !filename.trim() || filename.length > 255 ||
      /[\x00-\x1f"\\/]/.test(filename) || !Object.hasOwn(signatures, mimeType) || !(bytes instanceof Uint8Array) ||
      bytes.length > 4194304 || (total += bytes.length) > 4718592 ||
      !signatures[mimeType].equals(bytes.subarray(0, signatures[mimeType].length))) throw new TypeError();
  }
  return fields;
}
