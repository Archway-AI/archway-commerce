export function eventLabel(name: string) {
  if (name === "checkout_completed") return "Order completed";
  if (name === "payment_info_submitted") return "Payment info submitted";
  const words = name.replaceAll("_", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}
