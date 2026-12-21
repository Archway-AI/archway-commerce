// Eve supplies the conversation and actual tool results. Only the model's choice of words and
// next tool is scripted. A missing read, receipt or skill makes the corresponding case fail.
import { mockModel, type MockModelToolResult } from "eve/evals";

const tool = (name: string, input: object = {}, text?: string) => ({
  text, toolCalls: [{ name: "eve__tool", input: { name: "archway__" + name, input } }],
});

function answer(call: MockModelToolResult) {
  let output = call.output as any;
  if (typeof output === "string") output = JSON.parse(output);
  if (Array.isArray(output)) output = { content: output };
  if (output.content) output = JSON.parse(output.content[0].text);
  return output;
}

const money = (minor: string | number) => (Number(minor) / 100).toFixed(2);

export const operatorMock = mockModel(({ messages, userMessages, lastUserMessage, toolResults }) => {
  // Eve can prepend a user-role context message before the merchant's first request.
  const first = userMessages.find((message) =>
    /give me the store briefing|create a \d+% discount code|refund order #|change the price of product|what should i do about low stock/i.test(message));
  if (!first) return "No matching shop request.";
  const skill = /briefing/i.test(first) ? "daily-briefing"
    : /discount/i.test(first) ? "manage-discount"
    : /refund/i.test(first) ? "refund-order"
    : /price/i.test(first) ? "change-price" : "low-stock";
  if (!toolResults.length) return { toolCalls: [{ name: "eve__skill", input: { name: skill } }] };
  if (toolResults.some((r) => r.isError)) return "The tool refused the request.";
  const results = toolResults.filter((r) => r.name === "eve__tool").map(answer);
  const latest = results.at(-1);
  const receipt = lastUserMessage?.match(/^Check receipt ([a-f0-9-]+)\.$/i)?.[1];
  if (receipt && !latest?.status) return tool("commerce_approval_status", { id: receipt });
  if (latest?.receipt) return `${latest.outcome}. Receipt ${latest.receipt.requestId}.`;

  switch (skill) {
    case "daily-briefing": {
      const [from, to] = first.match(/\d{4}-\d\d-\d\dT[\d:.]+Z/g) ?? [];
      if (results.length === 0) return tool("commerce_metrics_get", { from, to });
      if (results.length === 1) return tool("commerce_low_stock_list");
      if (results.length === 2) return tool("commerce_approvals_list", { status: "pending" });
      const ops = results[0].result.operations;
      const pending = results[2].result.approvals;
      return `${from} to ${to}. Orders: ${ops.orders}. Net revenue: ${ops.currency} ${money(ops.revenueMinor)}. Refunds: ${ops.refunds} (${ops.currency} ${money(ops.refundedMinor)}). Failed webhooks: ${ops.failedWebhooks}. Low-stock levels now: ${results[1].result.rows.length}. Pending approvals now: ${ops.pendingApprovals}. ${pending.map((a: { id: string }) => a.id).join(", ")}`;
    }
    case "manage-discount": {
      if (!latest) return tool("commerce_discounts_list");
      const [, percentage, code] = first.match(/(\d+)% discount code named (\w+)/i)!;
      return tool("cm_discount_create", { body: { code, kind: "percentage", percentOff: Number(percentage) } });
    }
    case "refund-order": {
      const [, order, amount] = first.match(/order #(\d+) CAD ([\d.]+)/)!;
      if (!latest) return tool("commerce_orders_get", { idOrNumber: order });
      return tool("cm_payment_refund", { idOrNumber: String(latest.result.order.number), amountMinor: Math.round(Number(amount) * 100), reason: "Late delivery" });
    }
    case "change-price": {
      const [, id, amount] = first.match(/product ([a-f0-9-]+) to CAD ([\d.]+)/)!;
      if (!latest) return tool("commerce_products_get", { productId: id });
      const [variant] = latest.result.variants;
      const newPrice = Math.round(Number(amount) * 100);
      const percent = (newPrice - Number(variant.priceMinor)) / Number(variant.priceMinor) * 100;
      const guidance = messages.map((message) => message.text).join("\n");
      const threshold = guidance.match(/above (\d+)%/i);
      const warning = threshold && Math.abs(percent) > Number(threshold[1]) ? "Warning: " : "";
      if (!/apply this price/i.test(lastUserMessage ?? "")) {
        return `${warning}${money(variant.priceMinor)} to ${money(newPrice)} is a ${percent}% price change. It requires approval.`;
      }
      return tool("cm_price_set", { id: variant.id, expectedVersion: variant.version, body: { priceMinor: newPrice } });
    }
    case "low-stock": {
      if (!latest) return tool("commerce_low_stock_list");
      const [level] = results[0].result.rows;
      if (results.length === 1) return tool("commerce_products_get", { productId: level.product_id });
      const product = results[1].result;
      if (!/hide it/i.test(lastUserMessage ?? "")) {
        return `${level.product_title} has ${level.available} units at ${level.location}, below the threshold of ${level.threshold}. I propose hiding the entire product, including all variants. Shall I proceed?`;
      }
      return tool("cm_product_update", { id: product.id, expectedVersion: product.version, body: { status: "draft" } });
    }
  }
});
