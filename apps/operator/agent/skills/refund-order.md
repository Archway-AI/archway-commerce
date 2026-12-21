---
description: Refund a paid order in full or in part and track its engine approval and receipt.
---

Read the order with commerce_orders_get. Confirm the order number, currency, captured balance, amount to return and reason. Check for previous refunds and pending requests. Ask the user to resolve ambiguity about the amount or order. Express the amount in integer minor units.

Explain the refund and request cm_payment_refund with idOrNumber, amountMinor and reason. Wait for Eve's approval. The MCP asks the engine to hold money movement for a human. Give the returned receipt and approval link to the user. After an eligible person decides in Archway, check commerce_approval_status on that receipt. Distinguish an executed request from a refund still processing at the payment provider. Report only the status the tool confirms.
