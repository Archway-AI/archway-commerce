import { createHmac } from "node:crypto";

const LABEL = "archway:fraud-device-session:v1:";

export function fraudDeviceSessionId(key: string, orgId: string, checkoutId: string): string {
  if (!key) throw new Error("fraudDeviceSessionId needs a server secret");
  return createHmac("sha256", key).update(`${LABEL}${orgId}:${checkoutId}`).digest("hex").slice(0, 32);
}
