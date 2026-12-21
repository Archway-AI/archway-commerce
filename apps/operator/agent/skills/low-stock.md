---
description: Respond to low inventory by proposing a price increase, hiding the product or recording confirmed back-in-stock quantities.
---

Read commerce_low_stock_list. Identify the product, variant, location, available units and threshold. Read commerce_products_get for the current product status, variant price and versions. Propose an action and wait for the merchant's choice before submitting a write.

- To raise the price, agree on an amount and follow the change-price skill.
- To hide the product, explain that the entire product and all its variants leave the storefront. Use cm_product_update with the product id, expectedVersion and body.status set to draft.
- To mark stock back in, obtain the actual received or counted quantity and location. For confirmed incoming stock use cm_inventory_receive_incoming with the inventory item, location and quantity. For a verified count correction use cm_inventory_adjust with the reason and delta. Never manufacture units to clear an alert. If asked to subscribe shoppers to restock notifications, explain that this shop has no such operator tool.

Report Eve's decision, then the engine receipt and outcome if submitted. After execution, re-read the product or inventory to confirm the chosen change.
