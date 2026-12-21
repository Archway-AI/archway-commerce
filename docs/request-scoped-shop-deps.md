# Request-scoped shop dependencies

SERVERSCOPE1 moves shop settings and dependencies onto the request and registers the routes once. It then applies the cron dispatch budget to the remaining deployment jobs.

## Existing dispatch

`requestShop` reads verified domains and active shops from Postgres. It selects a shop by the existing credential, host, or capability. Storefront GraphQL receives only public URL settings from the token lookup. Health, fixed deployment endpoints, and preflights use deployment defaults.

`loadShopSettings` keeps decoded settings in a per-database map of up to 256 entries with a two-second TTL. `server.ts` also keeps up to 128 Hono routers. Each holds checkout and Stripe dependencies, email, customer accounts, media, webhook configuration, and the governed runtime that uses them. Settings read through `shopSettings` come from the request's AsyncLocalStorage. The deployment shares rate limiters and the Admin GraphQL throttle across routers.

Settings, sealed secrets, and store details writes invalidate the settings map in `src/shop/executors.ts`. The details route in `src/shop/details.ts` also invalidates it. Platform shop disable invalidates it after the transaction. Platform domain verification writes the binding and relies on the uncached domain lookup. None of these paths evicts the router directly. The next full shop dispatch compares the loaded settings against the router's saved settings.

## Request dispatch

Keep one Hono route table. Resolve the shop as before. Check the current settings and sealed secrets in one database snapshot. Reuse frozen decoded settings when the inputs and keyring match the cache entry. Bound the cache to 256 shops per database. Build checkout, mail, media, and governed dependencies for the request and store them alongside settings in AsyncLocalStorage.

Use request dependencies when a handler runs. Keep deployment defaults for the public GraphQL path and shopless requests. Preserve the settings repair fallback if loading settings or building dependencies fails. Keep deployment-wide rate limits and the Admin GraphQL throttle at application scope.

Capture the ordered method and path list before changing the router. Verify the new route table and run the shop tests before changing cron scheduling. Then run the cron tests, conformance runners, and the two-shop HTTP walk.

A response body can be read after the request handler returns. The response wrapper reenters the same async scope for stream pulls and cancellation. Each new dispatch clears an inherited shop scope before resolving its own shop.

The shared table includes the local media path for every shop. A storage adapter with no read method returns the same 404 as an unmounted path. The return portal limiter keys attempts by shop and client to keep local counters separate in the shared router.

## Cron dispatch

Use the reconcile dispatch loop and give each route one 50-second deadline. It records the attempt before reading shop settings, so a settings failure or delay cannot keep the same shop at the front. It visits the least recently attempted active shops first. A new Commerce table keeps independent attempt records per route across process restarts.

The checkout hold sweep receives the remaining time up to its existing eight-second limit. Publishing, module delivery, and server-event delivery check the deadline between work items. The other workers finish the unit they begin before the deadline. Their existing retry and claim rules still apply.

The dispatch keeps the existing response shapes and status rules. Deferred shops are omitted from the current results and counted in the dispatch log. Reconcile keeps its existing `unfinished` count. The governance outcome queue still processes deployment-wide rows, including platform and disabled-shop outcomes.
