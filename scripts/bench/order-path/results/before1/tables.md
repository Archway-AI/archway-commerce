### Concurrency 16, 50 shops, 50000 SKUs

3 timed runs of 60 s after a 30 s warm-up; 3 without any error (only those count). Cells are the median over the counted runs; "p95 range" is the lowest and highest run.

| operation | requests | p50 ms | p95 ms | p95 range | p99 ms | errors | statements | server ms (mean) | engine ms | db ms | pool wait ms | outside handler ms | large shop p95 | within 150 ms p95 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|:-:|
| sf_search | 476 | 289.7 | 489.4 | 461.7–580.7 | 6573.8 | 0 | 12 | 357.8 | 13.8 | 208.5 | 137.6 | 9.8 | 7486 (n 5) | no |
| sf_cart_create | 476 | 233.9 | 443.2 | 356.4–562.2 | 788.2 | 0 | 25 | 253.8 | 15.6 | 152 | 86.3 | 11.2 | 222.3 (n 5) | no |
| sf_cart_lines_add | 476 | 220.5 | 384.6 | 336.3–444.8 | 806.5 | 0 | 23 | 237.4 | 16.4 | 135 | 84.5 | 10.4 | 241.6 (n 5) | no |
| sf_cart_lines_update | 476 | 216.4 | 367.8 | 356.6–377.7 | 646 | 0 | 23 | 227.5 | 16.4 | 132.6 | 79 | 11.3 | 254.3 (n 5) | no |
| sf_cart_get | 476 | 209 | 359.1 | 349.8–432.8 | 487.5 | 0 | 21 | 213 | 14.1 | 116.8 | 80.3 | 10.6 | 262.8 (n 5) | no |
| sf_checkout_start | 476 | 461 | 827.1 | 700.9–996.8 | 1094.2 | 0 | 38 | 478.2 | 32.9 | 219.6 | 225.7 | 10.4 | 565.6 (n 5) | no |
| sf_webhook | 476 | 773.7 | 1568.9 | 1177.6–2002.6 | 2200.1 | 0 | 95 | 855.4 | 47.6 | 604.2 | 201.1 | 11 | 782.8 (n 5) | no |
| ucp_search_catalog | 480 | 383.4 | 796.4 | 630.4–895.2 | 1284.8 | 0 | 14 | 408.2 | 20.3 | 130.5 | 258.9 | 10.9 | 2113.9 (n 4) | no |
| ucp_create_cart | 480 | 270.8 | 568.9 | 446.2–687.1 | 720.8 | 0 | 19 | 303 | 22 | 138.6 | 141.6 | 11.9 | 342.7 (n 4) | no |
| ucp_update_cart | 480 | 491.5 | 979.8 | 818.7–1178.4 | 1688 | 0 | 48 | 539.4 | 32.6 | 319.5 | 187.3 | 10.7 | 566.2 (n 4) | no |
| ucp_get_cart | 480 | 210.3 | 478.8 | 345.9–522.6 | 731.1 | 0 | 15 | 220 | 20 | 100.3 | 104 | 10.3 | 226.2 (n 4) | no |
| ucp_create_checkout | 480 | 477.1 | 973.7 | 726.8–1137.2 | 1169.3 | 0 | 41 | 517.4 | 29 | 272.9 | 208.9 | 9.6 | 405.7 (n 4) | no |
| ucp_complete_checkout | 480 | 1322.6 | 2365.4 | 2199.7–2565.7 | 2812.9 | 0 | 145 | 1437.6 | 65.8 | 934.5 | 437.4 | 11.5 | 1282.1 (n 4) | no |

| run | seconds | shoppers | requests | req/s | errors | Storefront orders (webhooks / found) | UCP orders (completed / found) | server event loop busy (per process) | server CPU cores | client CPU cores | Postgres backends active / idle in transaction (mean) | load average at start → end | free memory MB at start → end |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| warmup | 31.5 | 169 | 1099 | 34.9 | 0 | 85 / 85 | 84 / 84 | 98.8% | 1.128 | 0.125 | 2.5100000000000002 / 5.25 | 3.9/3.1/3.4 → 5.9/3.6/3.5 | 10667 → 9851 |
| run1 | 62.2 | 317 | 2061 | 33.1 | 0 | 159 / 159 | 158 / 158 | 99.1% | 1.08 | 0.11199999999999999 | 1.9300000000000002 / 5.720000000000001 | 5.9/3.6/3.5 → 7.7/4.4/3.8 | 9851 → 9872 |
| run2 | 63.7 | 312 | 2026 | 31.8 | 0 | 154 / 154 | 158 / 158 | 98.6% | 1.03 | 0.10099999999999999 | 2.09 / 5.58 | 7.7/4.4/3.8 → 9.9/5.7/4.3 | 9869 → 10014 |
| run3 | 61.3 | 327 | 2125 | 34.6 | 0 | 163 / 163 | 164 / 164 | 99.5% | 1.0659999999999998 | 0.11800000000000001 | 1.9100000000000001 / 5.71 | 9.9/5.7/4.3 → 9.4/6.4/4.7 | 10014 → 10149 |

No errors in any run, warm-up included.

### Experiment: concurrency 16 over two server processes (not the product's configuration)

3 timed runs of 30 s after a 10 s warm-up; 3 without any error (only those count). Cells are the median over the counted runs; "p95 range" is the lowest and highest run.

| operation | requests | p50 ms | p95 ms | p95 range | p99 ms | errors | statements | server ms (mean) | engine ms | db ms | pool wait ms | outside handler ms | large shop p95 | within 150 ms p95 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|:-:|
| sf_search | 451 | 144.3 | 261.4 | 241.7–423.4 | 10166.7 | 0 | 12 | 459.7 | 8.9 | 448.1 | 5 | 5.5 | 10212.2 (n 12) | no |
| sf_cart_create | 451 | 120.9 | 275.9 | 180.8–463.8 | 470.7 | 0 | 26 | 129.6 | 10.5 | 116.3 | 2.8 | 8.1 | 164.6 (n 12) | no |
| sf_cart_lines_add | 451 | 113.6 | 209.2 | 148.8–393.6 | 337 | 0 | 24 | 117.6 | 10.8 | 104.4 | 2.3 | 7.1 | 133.4 (n 12) | no |
| sf_cart_lines_update | 451 | 113.5 | 200.2 | 148.4–397.3 | 305.4 | 0 | 24 | 115.8 | 11.3 | 101.7 | 2.8 | 7.3 | 123 (n 12) | no |
| sf_cart_get | 451 | 107.1 | 220.3 | 140.4–354 | 303 | 0 | 22 | 110.8 | 10.2 | 97.4 | 2.6 | 7.7 | 115.7 (n 12) | no |
| sf_checkout_start | 451 | 190.4 | 409.4 | 231.9–532.5 | 672.1 | 0 | 38 | 205.5 | 17.7 | 182.8 | 5 | 7.9 | 300.3 (n 12) | no |
| sf_webhook | 451 | 467.4 | 845.8 | 533.4–1373.4 | 1075.5 | 0 | 96 | 494.1 | 31.4 | 458.5 | 4.1 | 7.4 | 688.5 (n 12) | no |
| ucp_search_catalog | 452 | 142.8 | 287.9 | 196.2–541.1 | 1244.8 | 0 | 15 | 180.6 | 12.3 | 149.9 | 18.5 | 10.2 | 1912 (n 7) | no |
| ucp_create_cart | 452 | 104.4 | 286.4 | 173.3–451.7 | 376.1 | 0 | 20 | 121.5 | 10.8 | 107.1 | 3.5 | 8.1 | 96.2 (n 7) | no |
| ucp_update_cart | 452 | 233.4 | 491.9 | 291.7–864.6 | 624.8 | 0 | 49 | 252.5 | 19.7 | 229.6 | 3.3 | 7.4 | 250.5 (n 7) | no |
| ucp_get_cart | 452 | 85.9 | 174.9 | 110.8–328.1 | 228.5 | 0 | 17 | 89.2 | 6.9 | 81.9 | 0.7 | 6.6 | 99.8 (n 7) | no |
| ucp_create_checkout | 452 | 191.8 | 463.4 | 301.5–716.5 | 592.1 | 0 | 42 | 214.9 | 16 | 197.3 | 2.5 | 6.6 | 192.3 (n 7) | no |
| ucp_complete_checkout | 452 | 635.3 | 1014.5 | 800.3–2210.1 | 1265.9 | 0 | 147 | 665.9 | 49.3 | 611.9 | 4.7 | 6.7 | 658.5 (n 7) | no |

| run | seconds | shoppers | requests | req/s | errors | Storefront orders (webhooks / found) | UCP orders (completed / found) | server event loop busy (per process) | server CPU cores | client CPU cores | Postgres backends active / idle in transaction (mean) | load average at start → end | free memory MB at start → end |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| warmup | 13.6 | 105 | 683 | 50.3 | 0 | 53 / 53 | 52 / 52 | 81.1%, 79.5% | 1.8430000000000002 | 0.172 | 3.44 / 6.24 | 3.5/5.2/4.4 → 4.6/5.4/4.5 | 10585 → 10025 |
| run1 | 31.9 | 322 | 2092 | 65.6 | 0 | 160 / 160 | 162 / 162 | 95%, 94.6% | 2.011 | 0.155 | 3.9299999999999997 / 7.88 | 4.6/5.4/4.5 → 6.9/5.9/4.7 | 10025 → 9843 |
| run2 | 34.7 | 365 | 2374 | 68.4 | 0 | 184 / 184 | 181 / 181 | 87.4%, 85.9% | 1.805 | 0.133 | 4.96 / 6.409999999999999 | 6.9/5.9/4.7 → 8/6.3/4.9 | 9843 → 9630 |
| run3 | 34.8 | 216 | 1403 | 40.3 | 0 | 107 / 107 | 109 / 109 | 85.7%, 86.1% | 1.584 | 0.132 | 4.1899999999999995 / 6.94 | 8/6.3/4.9 → 10.1/7/5.2 | 9631 → 9016 |

No errors in any run, warm-up included.

### Service time: concurrency 1, same catalogue

3 timed runs of 30 s after a 10 s warm-up; 3 without any error (only those count). Cells are the median over the counted runs; "p95 range" is the lowest and highest run.

| operation | requests | p50 ms | p95 ms | p95 range | p99 ms | errors | statements | server ms (mean) | engine ms | db ms | pool wait ms | outside handler ms | large shop p95 | within 150 ms p95 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|:-:|
| sf_search | 96 | 65.4 | 90 | 81.9–119.4 | 4450.4 | 0 | 12 | 225.2 | 7 | 215.5 | 1.8 | 2.5 | 4995.3 (n 2) | yes |
| sf_cart_create | 96 | 34.2 | 49.6 | 48.6–65 | 68.3 | 0 | 23 | 34 | 8.6 | 24.4 | 1 | 2.4 | 57.6 (n 2) | yes |
| sf_cart_lines_add | 96 | 32.4 | 43.8 | 43.4–67.7 | 107.5 | 0 | 23 | 33.4 | 9.4 | 22.9 | 1.1 | 2.3 | 68 (n 2) | yes |
| sf_cart_lines_update | 96 | 31.2 | 47.2 | 46.5–64.4 | 87.3 | 0 | 23 | 32.7 | 9 | 22.7 | 1.1 | 2.1 | 64.9 (n 2) | yes |
| sf_cart_get | 96 | 30.1 | 51.1 | 47.4–64.6 | 66.8 | 0 | 21 | 31.1 | 7.9 | 22 | 1.1 | 2.1 | 70.3 (n 2) | yes |
| sf_checkout_start | 96 | 44.5 | 73 | 62–108.1 | 107.4 | 0 | 38 | 46.4 | 13.3 | 32.7 | 0.3 | 2.4 | 76.2 (n 2) | yes |
| sf_webhook | 96 | 112.8 | 171.5 | 141.9–254.7 | 247.1 | 0 | 93 | 116.9 | 29.1 | 87.4 | 0.4 | 2.1 | 182.4 (n 2) | no |
| ucp_search_catalog | 95 | 53.1 | 142.5 | 128.3–155.3 | 1385.8 | 0 | 15 | 86.9 | 5.7 | 79.9 | 1.5 | 2.9 | 1385.8 (n 3) | yes |
| ucp_create_cart | 95 | 30.3 | 41 | 41–59.6 | 63.1 | 0 | 20 | 30 | 8.3 | 21.5 | 0.2 | 2.3 | 33.3 (n 3) | yes |
| ucp_update_cart | 95 | 68.6 | 91.6 | 82.7–117.9 | 147 | 0 | 49 | 68.3 | 17.7 | 50.4 | 0.3 | 2 | 66.6 (n 3) | yes |
| ucp_get_cart | 95 | 23.8 | 33.2 | 29.8–41.7 | 64.5 | 0 | 17 | 23.5 | 6.6 | 16.6 | 0.1 | 2 | 23.7 (n 3) | yes |
| ucp_create_checkout | 95 | 55 | 84.8 | 66.7–86.7 | 112.5 | 0 | 39 | 54.9 | 14.9 | 39.6 | 0.3 | 2.2 | 52.2 (n 3) | yes |
| ucp_complete_checkout | 95 | 186 | 236.8 | 221.2–247.2 | 402.5 | 0 | 142 | 189.4 | 49.3 | 138.8 | 1.3 | 2.1 | 198.6 (n 3) | no |

| run | seconds | shoppers | requests | req/s | errors | Storefront orders (webhooks / found) | UCP orders (completed / found) | server event loop busy (per process) | server CPU cores | client CPU cores | Postgres backends active / idle in transaction (mean) | load average at start → end | free memory MB at start → end |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| warmup | 12.6 | 23 | 150 | 11.9 | 0 | 12 / 12 | 11 / 11 | 28.8% | 0.337 | 0.076 | 0.71 / 0.18 | 9.4/6.4/4.7 → 7.9/6.3/4.6 | 10100 → 10124 |
| run1 | 30.3 | 76 | 494 | 16.3 | 0 | 38 / 38 | 38 / 38 | 44.4% | 0.484 | 0.071 | 0.45 / 0.33999999999999997 | 7.9/6.3/4.6 → 6/5.9/4.6 | 10124 → 10226 |
| run2 | 30.3 | 55 | 358 | 11.8 | 0 | 28 / 28 | 27 / 27 | 37.6% | 0.41700000000000004 | 0.057999999999999996 | 0.5700000000000001 / 0.3 | 6/5.9/4.6 → 5.3/5.8/4.6 | 10220 → 10317 |
| run3 | 30.5 | 60 | 390 | 12.8 | 0 | 30 / 30 | 30 / 30 | 38.2% | 0.43200000000000005 | 0.052000000000000005 | 0.5599999999999999 / 0.29 | 5.3/5.8/4.6 → 4.5/5.6/4.5 | 10318 → 10416 |

No errors in any run, warm-up included.
