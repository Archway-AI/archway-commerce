---
description: Change a variant price and warn the merchant about increases or decreases over ten percent before approval.
---

Find the product and read commerce_products_get. Match the exact variant. Read its ID, current price in minor units, currency and version. Confirm the requested price and currency. Show old price, new price and the signed percentage change. Calculate the magnitude as 100 × absolute(new − old) / old. Above 10%, send the merchant a warning with the old price, new price and percentage. End the turn and wait for their choice before calling the write tool. An increase from zero has no finite percentage and needs the same warning and decision. If the price already matches, report it and stop.

Use cm_price_set with the variant id, expectedVersion and body.priceMinor. Wait for Eve's approval for every price change. By default the engine also holds a change over 10% for a person. Report the actual outcome and receipt. Never divide a large change into smaller writes.
