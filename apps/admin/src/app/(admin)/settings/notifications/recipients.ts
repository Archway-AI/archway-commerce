/** Pure helpers for Settings > Notifications > Staff notifications: what the row says, and the checks on a new address. */
export const recipientCount = (n: number): string => (n === 0 ? "No recipients yet" : n === 1 ? "1 recipient" : `${n} recipients`);

/** The engine lower-cases and de-duplicates the list; this mirrors its address rule so a bad one is refused before the request. */
export function checkRecipient(input: string, existing: readonly string[]): { ok: true; address: string } | { ok: false; message: string } {
  const address = input.trim().toLowerCase();
  if (!address) return { ok: false, message: "Enter an email address." };
  if (address.length > 254 || !/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(address)) return { ok: false, message: "Enter one email address, such as name@example.com." };
  if (existing.some((a) => a.toLowerCase() === address)) return { ok: false, message: "This address is already a recipient." };
  if (existing.length >= 100) return { ok: false, message: "You can add up to 100 recipients." };
  return { ok: true, address };
}
