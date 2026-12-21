---
description: Answer what needs my approval, list pending shop requests or check the status of a known receipt.
---

Call commerce_approvals_list with status pending. For a specific receipt use commerce_approval_status with its id. List the action, receipt ID, target or amount, reason, and expiry when supplied. Give the approval link if the tool supplies it. State who may decide under the shop's policy. If eligibility for the current person is unknown, describe the shop's pending requests without claiming every request is theirs to approve. Report an empty pending list directly. The human decides in Archway using their own identity.

The list contains at most 200 requests. When it returns 200, call commerce_metrics_get and report its current result.operations.pendingApprovals. Indicate how many of those the list returned.
