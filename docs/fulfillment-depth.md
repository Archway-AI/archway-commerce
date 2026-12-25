# Fulfilment depth: where we follow Shopify and where we do not

Admin routes are under `/admin/v1/orgs/:orgId`. Migration `db/0605_fulfillment_depth.sql` adds the CHECK constraints with `NOT VALID`. Migration `db/0606_fulfillment_depth_validate.sql` validates them separately.

## What follows Shopify

| Area | Shopify input or type followed | Our route |
|---|---|---|
| Fulfilment order | `FulfillmentOrder` (status, `supportedActions`, `deliveryMethod`, `fulfillAt`, line items with total, fulfilled and remaining quantity) | `GET /orders/:id/fulfillment-orders`, `GET /fulfillment-orders/:id` |
| Move | `fulfillmentOrderMove`: `newLocationId`, `fulfillmentOrderLineItems: [{id, quantity}]` | `POST /fulfillment-orders/:id/move` |
| Hold | `fulfillmentOrderHold`, `FulfillmentHoldReason` (all eight values), `handle`, `externalId`, `reasonNotes`; a handle can be used once; at most 10 holds | `POST .../hold`, `POST .../release-hold` |
| Reschedule | `fulfillmentOrderReschedule`: `newFulfillAt` | `POST .../reschedule` |
| Create fulfilment | `FulfillmentInput`: `lineItemsByFulfillmentOrder`, `trackingInfo {company, number, url}`, `notifyCustomer` | `POST /orders/:id/fulfillments` |
| Edit tracking | `fulfillmentTrackingInfoUpdate`: `trackingInfoInput`, `notifyCustomer` | `PATCH /fulfillments/:id` |
| Shipment events | `fulfillmentEventCreate`, `FulfillmentEventStatus` (all eleven values), `FulfillmentEvent` fields | `POST /fulfillments/:id/events` |
| Webhook topics | `fulfillment_orders/*`, `fulfillment_events/create`, `fulfillments/update` | outbox |
| Errors | `userErrors: [{field, message, code}]` in 4xx bodies (`TAKEN`, `GREATER_THAN_ZERO`, `INVALID_LINE_ITEM_QUANTITY`, `DUPLICATED_FULFILLMENT_ORDER_LINE_ITEMS`, `FULFILLMENT_ORDER_NOT_FOUND`) | all routes |

## Departures

Each departure has an entry in `conformance/fulfillment/departures.json`, and `src/fulfillment/departures.test.ts` fails when the test named there does not exist.

| Id | Shopify does | We do | Why |
|---|---|---|---|
| move-merges | `fulfillmentOrderMove` makes a new fulfilment order at the new location | The lines join the fulfilment order the order already has at that location, or a new one if there is none. The answer names `movedFulfillmentOrder`, `originalFulfillmentOrder` and `remainingFulfillmentOrder` as Shopify does | One order should not show two cards for one place. A move into a fulfilment order that is on hold or scheduled is refused (409, field `newLocationId`), so held units are never joined by units that were free to ship. A scheduled fulfilment order keeps its `fulfillAt` where it goes; moving it into one that can ship now is refused (409, field `newLocationId`) |
| move-force | No `force` argument. A move to a location without stock is refused | Same refusal, for every unit the new location must cover: the units that move with their committed stock, and the units the order holds no stock for anywhere (an order paid after its checkout expired holds none), unless the location allows overselling. `force: true` moves anyway. The new location's on-hand is raised by a `correction` ledger entry that names the move, and the units the order holds no stock for anywhere are committed to the order at that location in the same move, so the shipment from there takes them and the stock is not free for another order. Refusing `force` for an order that holds nothing was the other choice; it was not taken because it would remove the merchant's only way out when the stock is really there. An unforced move commits the order's unheld units at the new location when it has them free, and refuses with 409 when it has not, as the `force` path does: before, an unforced move committed nothing, so two orders that held no stock could both move to a location with 5 free units (2 and 4 units) and both ship. The late-paid shipment (a payment after the checkout expired, moved without `force`) is a separate item | A merchant who knows the stock is there needs a way to say so, with a trace |
| hold-whole | A hold can cover some lines, which splits the fulfilment order | A hold covers the whole fulfilment order. A request that names fewer lines than are left is refused (409, `FULFILLMENT_ORDER_NOT_SPLITTABLE`); naming every line in full is accepted | A split by hold doubles the states a fulfilment order can be in |
| release-named | `fulfillmentOrderReleaseHold` with no `holdIds` releases every hold on the fulfilment order, but an app releases only the holds it placed | `holdIds` (FulfillmentHold gids or our ids), `handle` or `externalId` name the holds to release. With none named, the one hold there is is released; with several, the request is refused (400, field `holdIds`) and nothing changes. The admin lists every hold, each with its own Release | Holds here have no owning app, so "every hold" would let one party lift another's (a fraud app's hold, say) by leaving the name out |
| gate-hold-managed | Apps choose handles and release their own holds. All holds count toward the limit of ten. | Commerce reserves `fraud:` and `landed_cost:` regardless of case. It rejects those handles with 400 `RESERVED` and rejects an entire release that includes a gate hold with 409 `GATE_HOLD_MANAGED`. Gate holds on each open fulfilment order leave all ten merchant holds available. | Shipping waits for every active gate. Fraud requires approval or an audited override. Landed cost requires a confirmed commit or an audited DAP waiver after refund and disclosure. |
| incomplete-derived | `INCOMPLETE` is set by a fulfilment service that cannot fulfil | `incomplete` is derived from a failed shipment of a provider, or set by the service's `fulfillmentOrderClose`; the second stays `incomplete` while the request is `accepted` or `cancellation_rejected` and nothing has shipped | A close needs no column of its own: the status is kept by the request that the service answered |
| reschedule-open | `fulfillmentOrderReschedule` works on `SCHEDULED` orders only | Also on `open` ones, which then become `scheduled` | Merchants schedule before the date is known |
| local-needs-zip | Local delivery is offered by a customer's address | A zone is offered only when the address has a postcode (and, for a radius zone, the geocoder knows it). The rate has id `local:<zoneId>` and rides in the pricing engine's `pickup` list, because the engine is a Wasm module that is not rebuilt | No change to the engine; same result for the customer |
| carrier-inbound-key | Carriers push through a carrier service app | `POST /carriers/:carrier/events` takes the admin API key of an integration, and no per-shop HMAC secret | Reuses the key store; a signed push is a later step |
| slip-escaped | Liquid in Shopify does not escape output unless `escape` is used | The packing slip engine (liquidjs) escapes every output, has no file access and bounds time and memory | A merchant template renders customer text, so it must be safe by default |
| slip-person-only | An app with the right access scope edits an order printing template | Only a person changes the packing slip template (`cm.packing_slip_template.set` is level 1 and `reset` is refused to an agent key; neither is an operator tool nor open to an app token). Staff ask and an owner approves | A template renders a customer's name, address and phone for staff. What it may contain is a person's call (LESSONS item 20) |
| slip-contained | An order printing template may load images, styles and links from any host | A printed slip may contain only an allow-list of tags and attributes. Its images come from the shop's own files (`/media/<shop>/<file>`, the storage origin and `ARCHWAY_MEDIA_ORIGINS`) or are inline `data:` images; links, meta, style imports, scripts, forms and `srcset` are removed. The page's Content-Security-Policy loads nothing else and sends no referrer. A shop logo on another host is not printed; the shop name is | A slip is opened with personal data on it; a template that names another host could send that data there. The deployment must name the media origin (`ARCHWAY_MEDIA_ORIGINS`) in both the engine and the admin app, or hosted images are not shown, only inline ones |

## Cancellation requests and the 3PL scope

A merchant asks a fulfilment service to cancel an accepted request (`fulfillmentOrderSubmitCancellationRequest`, `POST /fulfillment-orders/:id/cancellation-request`); the service's own app accepts or rejects it, or closes the fulfilment order as incomplete (`fulfillmentOrderClose`). `request_status` goes `accepted` -> `cancellation_requested` -> `cancellation_accepted` | `cancellation_rejected`. Until the service answers, the fulfilment order is not moved or fulfilled by hand; a rejected cancellation keeps it at the service; an accepted one lets it move, or be submitted afresh. An app reads `fulfillment_orders/*` webhooks with a fulfilment order read scope and `read_customers` (the payload carries the buyer), and its own queue through `assignedFulfillmentOrders`. Shopify's `FulfillmentService` is not a `Node`, so `node(id:)` answers fulfilment orders only; read a service with `fulfillmentService(id:)`.

## Limits Shopify does not state

- A shipment event's `happenedAt` may be at most 5 minutes after the server's clock (`MAX_EVENT_SKEW_MS`). Later is a 400 on `happenedAt`; a polled carrier event that far ahead is skipped.
- A local delivery order whose Stripe-collected address is outside its zone is held for a person (it is not refused: the shopper has paid).

## Not checked against Shopify

Nothing here was run against a real Shopify shop. The shapes come from the Admin API documentation.
