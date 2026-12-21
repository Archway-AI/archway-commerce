---
description: Prepare a scheduled morning briefing or answer a request for store performance, stock, pending approvals and webhook failures.
---

Use the last complete UTC calendar day unless the user names another interval. State the exact start, end and timezone. Call commerce_metrics_get with ISO instants `from` (inclusive) and `to` (exclusive). Read `result.operations`. Report orders placed, net revenue, successful refund count and amount, and failed webhook deliveries. Use the currency and its minor-unit precision for both amounts. Report retained webhook deliveries created in the window that exhausted their retries on current subscriptions. Removed subscriptions have no delivery history.

Call commerce_low_stock_list for current location-level rows. Give the count of low-stock rows and name the affected items, locations, available units and thresholds. Call commerce_approvals_list with status pending. Use result.operations.pendingApprovals for the total. Name the action and receipt ID for each request you mention. Label both lists as current snapshots. For a missing or failed read, name the missing figure. Never substitute zero or estimate from traffic or webhook subscriptions. This skill only reads the shop.
