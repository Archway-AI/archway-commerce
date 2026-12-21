---
description: Create or edit a code or automatic discount and check when it takes effect.
---

Read commerce_discounts_list. Match the existing discount by code or ID for an edit. Ask for the missing terms, such as code versus automatic, percentage or fixed amount, scope, dates and any limits. Summarize the terms, value and affected customers before requesting the write.

Use cm_discount_create with the discount fields under body. For an edit, use cm_discount_update with the existing id, expectedVersion and only the changed fields under body. For a percentage code use method code, kind percentage, code and percentOff. For a fixed amount confirm currency and amountOffMinor. Wait for Eve's approval, then report the engine's receipt and outcome. If pending, use commerce_approval_status after the merchant decides.
