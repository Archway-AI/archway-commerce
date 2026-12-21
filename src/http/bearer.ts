import { createHash, timingSafeEqual } from "node:crypto";

export function hasBearer(header: string | undefined, secret: string | undefined): boolean {
  const token = /^Bearer ([^\s,]+)$/i.exec(header ?? "")?.[1];
  if (!secret || !token) return false;
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(token), digest(secret));
}
