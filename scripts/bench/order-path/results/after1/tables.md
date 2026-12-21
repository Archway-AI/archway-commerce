### Concurrency 16, 50 shops, 50000 SKUs

3 timed runs of 60 s after a 30 s warm-up; 3 without any error (only those count). Cells are the median over the counted runs; "p95 range" is the lowest and highest run.

| operation | requests | p50 ms | p95 ms | p95 range | p99 ms | errors | statements | server ms (mean) | engine ms | db ms | pool wait ms | outside handler ms | large shop p95 | within 150 ms p95 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|:-:|
| sf_search | 537 | 254.7 | 477.1 | 370–802.7 | 6619.7 | 0 | 12 | 426.9 | 13.5 | 288.6 | 125 | 9.7 | 7677.1 (n 13) | no |
| sf_cart_create | 537 | 222.8 | 404.6 | 316.9–561.7 | 668.6 | 0 | 25 | 234.3 | 14.7 | 140.7 | 78.9 | 11.1 | 443 (n 13) | no |
| sf_cart_lines_add | 537 | 228.5 | 333.6 | 284.6–564.5 | 459.5 | 0 | 23 | 225.9 | 15.5 | 126.3 | 84.1 | 10.1 | 629.9 (n 13) | no |
| sf_cart_lines_update | 537 | 219.2 | 313.4 | 299.3–579.3 | 369.1 | 0 | 24 | 217.3 | 15 | 117.9 | 84.5 | 10 | 283.6 (n 13) | no |
| sf_cart_get | 537 | 205 | 283.6 | 273.7–447 | 376.4 | 0 | 22 | 200.6 | 14.2 | 107 | 79.5 | 10.2 | 304.8 (n 13) | no |
| sf_checkout_start | 537 | 394.9 | 551.9 | 523.7–891.4 | 743.1 | 0 | 35 | 397 | 30 | 192.2 | 174.8 | 9.4 | 538.3 (n 13) | no |
| sf_webhook | 537 | 661.8 | 958 | 872.5–1267.7 | 1080.7 | 0 | 79 | 664.4 | 42 | 444.1 | 178.4 | 9.6 | 899.6 (n 13) | no |
| ucp_search_catalog | 538 | 349.6 | 595.9 | 525.5–685.5 | 1642.1 | 0 | 13 | 379.2 | 18.9 | 135 | 225.3 | 11.7 | 1855 (n 10) | no |
| ucp_create_cart | 538 | 231 | 430.8 | 361–522 | 607.6 | 0 | 18 | 239.8 | 20 | 112.8 | 107 | 11 | 342.7 (n 10) | no |
| ucp_update_cart | 538 | 442.7 | 671.4 | 587.4–881 | 778.1 | 0 | 47 | 452.3 | 28.5 | 270.6 | 153.3 | 9.8 | 700.5 (n 10) | no |
| ucp_get_cart | 538 | 194.2 | 295.7 | 232–414.2 | 417.9 | 0 | 14 | 193.6 | 17.5 | 85.7 | 90.4 | 9.9 | 292.1 (n 10) | no |
| ucp_create_checkout | 538 | 428.8 | 694.4 | 611.5–1083 | 855.9 | 0 | 39 | 435.7 | 26.9 | 238.9 | 169.8 | 9.9 | 601.7 (n 10) | no |
| ucp_complete_checkout | 538 | 1130.4 | 1881 | 1422–2770.3 | 2173.5 | 0 | 127 | 1165.4 | 58.2 | 727.4 | 379.8 | 10.1 | 1593.3 (n 10) | no |

| run | seconds | shoppers | requests | req/s | errors | Storefront orders (webhooks / found) | UCP orders (completed / found) | server event loop busy (per process) | server CPU cores | client CPU cores | Postgres backends active / idle in transaction (mean) | load average at start → end | free memory MB at start → end |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| warmup | 35.2 | 191 | 1242 | 35.3 | 0 | 96 / 96 | 95 / 95 | 89% | 1 | 0.107 | 1.7100000000000002 / 5.08 | 3.4/3/2.7 → 7.6/4.1/3.1 | 10115 → 8554 |
| run1 | 61.2 | 363 | 2357 | 38.5 | 0 | 179 / 179 | 184 / 184 | 99.6% | 1.0759999999999998 | 0.10400000000000001 | 2.18 / 5.54 | 7.6/4.1/3.1 → 8/4.8/3.4 | 8553 → 9337 |
| run2 | 61.7 | 320 | 2082 | 33.8 | 0 | 162 / 162 | 158 / 158 | 99% | 1.079 | 0.11699999999999999 | 2.08 / 5.63 | 8/4.8/3.4 → 7.8/5.3/3.7 | 9337 → 10080 |
| run3 | 63.1 | 392 | 2548 | 40.4 | 0 | 196 / 196 | 196 / 196 | 96.8% | 1.035 | 0.10099999999999999 | 2.2199999999999998 / 5.38 | 7.8/5.3/3.7 → 8.8/6.1/4 | 10080 → 9592 |

No errors in any run, warm-up included.

### Experiment: concurrency 16 over two server processes (not the product's configuration)

3 timed runs of 30 s after a 10 s warm-up; 3 without any error (only those count). Cells are the median over the counted runs; "p95 range" is the lowest and highest run.

| operation | requests | p50 ms | p95 ms | p95 range | p99 ms | errors | statements | server ms (mean) | engine ms | db ms | pool wait ms | outside handler ms | large shop p95 | within 150 ms p95 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|:-:|
| sf_search | 413 | 193 | 509.2 | 282.4–765.5 | 8052.2 | 0 | 12 | 453.3 | 10.2 | 439.7 | 6.2 | 7 | 8401.1 (n 12) | no |
| sf_cart_create | 413 | 143.1 | 313.1 | 193.5–378.6 | 458.4 | 0 | 26 | 151.9 | 12.7 | 136.1 | 3.1 | 9.7 | 147.9 (n 12) | no |
| sf_cart_lines_add | 413 | 137.8 | 255.3 | 177.6–330.7 | 366.8 | 0 | 24 | 140.7 | 13.8 | 123.2 | 3.7 | 9.4 | 147.3 (n 12) | no |
| sf_cart_lines_update | 413 | 143.1 | 228 | 182.8–347.3 | 404.2 | 0 | 24 | 141.5 | 13.2 | 125 | 3.3 | 9.2 | 180.6 (n 12) | no |
| sf_cart_get | 413 | 125 | 220.9 | 156.6–328.1 | 347.7 | 0 | 22 | 125.1 | 11.3 | 110.7 | 3.1 | 9.7 | 97 (n 12) | no |
| sf_checkout_start | 413 | 215 | 356.8 | 289.1–584.4 | 532.9 | 0 | 35 | 217.1 | 18.7 | 194.2 | 4.2 | 9.3 | 184.2 (n 12) | no |
| sf_webhook | 413 | 473 | 877.6 | 718.2–972.2 | 1077 | 0 | 79 | 487.7 | 35.2 | 448.5 | 4 | 8.8 | 520.9 (n 12) | no |
| ucp_search_catalog | 411 | 177.6 | 294.5 | 239–685.1 | 2432.8 | 0 | 13 | 237.5 | 13.7 | 207.5 | 16.3 | 10.2 | 2753.9 (n 14) | no |
| ucp_create_cart | 411 | 128.5 | 324.6 | 181.4–396 | 463 | 0 | 19 | 145.2 | 12.6 | 127.4 | 2.6 | 10.7 | 238.6 (n 14) | no |
| ucp_update_cart | 411 | 265.2 | 395.7 | 347.9–585.2 | 659 | 0 | 48 | 274.1 | 22.7 | 249.2 | 2.5 | 8.3 | 463.2 (n 14) | no |
| ucp_get_cart | 411 | 87.4 | 181 | 130.9–247.1 | 240.1 | 0 | 16 | 90 | 7.7 | 81.9 | 0.6 | 8.4 | 212 (n 14) | no |
| ucp_create_checkout | 411 | 219.7 | 361.2 | 314.9–516.6 | 684.9 | 0 | 40 | 231.5 | 19 | 210.8 | 1.6 | 8.3 | 356.1 (n 14) | no |
| ucp_complete_checkout | 411 | 698 | 1402.7 | 816.6–1472.4 | 1565.2 | 0 | 124 | 771.6 | 61.2 | 705.1 | 5.3 | 8.6 | 1420.3 (n 14) | no |

| run | seconds | shoppers | requests | req/s | errors | Storefront orders (webhooks / found) | UCP orders (completed / found) | server event loop busy (per process) | server CPU cores | client CPU cores | Postgres backends active / idle in transaction (mean) | load average at start → end | free memory MB at start → end |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| warmup | 11.8 | 90 | 585 | 49.7 | 0 | 45 / 45 | 45 / 45 | 94.1%, 95.4% | 2.065 | 0.196 | 4.39 / 7.26 | 3.9/4.9/3.9 → 5/5.1/4 | 10576 → 10027 |
| run1 | 36.8 | 333 | 2165 | 58.8 | 0 | 167 / 167 | 166 / 166 | 83.3%, 81.3% | 1.771 | 0.134 | 4.470000000000001 / 6.24 | 5/5.1/4 → 8.9/6.2/4.4 | 10026 → 9435 |
| run2 | 33.4 | 219 | 1424 | 42.7 | 0 | 110 / 110 | 109 / 109 | 90%, 90.6% | 1.784 | 0.168 | 3.5 / 7.65 | 8.9/6.2/4.4 → 10.7/7/4.7 | 9435 → 9420 |
| run3 | 33.4 | 272 | 1768 | 52.9 | 0 | 136 / 136 | 136 / 136 | 89.4%, 89.6% | 1.844 | 0.135 | 4.74 / 6.8 | 10.7/7/4.7 → 13.3/8/5.1 | 9425 → 8780 |

No errors in any run, warm-up included.

### Service time: concurrency 1, same catalogue

3 timed runs of 30 s after a 10 s warm-up; 3 without any error (only those count). Cells are the median over the counted runs; "p95 range" is the lowest and highest run.

| operation | requests | p50 ms | p95 ms | p95 range | p99 ms | errors | statements | server ms (mean) | engine ms | db ms | pool wait ms | outside handler ms | large shop p95 | within 150 ms p95 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|:-:|
| sf_search | 105 | 63.6 | 95.4 | 92.2–96.2 | 4637.1 | 0 | 12 | 208.4 | 6.8 | 199.8 | 1.9 | 2.1 | 4993.8 (n 2) | yes |
| sf_cart_create | 105 | 32.7 | 51.3 | 46.8–57.2 | 53.6 | 0 | 23 | 31.8 | 8.4 | 22.3 | 1 | 2.2 | 52.3 (n 2) | yes |
| sf_cart_lines_add | 105 | 33.6 | 42.5 | 41.1–52.8 | 54.9 | 0 | 23 | 32.4 | 9.1 | 22.3 | 1 | 2 | 44.7 (n 2) | yes |
| sf_cart_lines_update | 105 | 32.6 | 43.3 | 42.6–52.2 | 48.1 | 0 | 23 | 32 | 8.9 | 21.7 | 1 | 2.2 | 40.6 (n 2) | yes |
| sf_cart_get | 105 | 29.9 | 42.3 | 37.3–43.1 | 45.9 | 0 | 21 | 28.3 | 7.7 | 19.6 | 1 | 2.2 | 37.9 (n 2) | yes |
| sf_checkout_start | 105 | 43.7 | 66.3 | 54.2–73.1 | 73.6 | 0 | 38 | 44.3 | 12.9 | 30.8 | 0.3 | 2.2 | 60 (n 2) | yes |
| sf_webhook | 105 | 100.4 | 143.5 | 130.7–169.7 | 156.1 | 0 | 78 | 102.4 | 26.6 | 75.4 | 0.4 | 2.2 | 126.3 (n 2) | yes |
| ucp_search_catalog | 103 | 57.1 | 91 | 73.2–109.8 | 746.9 | 0 | 14 | 70.3 | 5.7 | 63.8 | 1.3 | 2.7 | 1145 (n 2) | yes |
| ucp_create_cart | 103 | 29 | 37.9 | 34.7–48.8 | 68.7 | 0 | 19 | 28.7 | 8 | 20.1 | 0.2 | 2.8 | 30.6 (n 2) | yes |
| ucp_update_cart | 103 | 65.4 | 77.8 | 76.5–114.1 | 82.4 | 0 | 48 | 65.1 | 17.2 | 47.7 | 0.2 | 2.2 | 63.3 (n 2) | yes |
| ucp_get_cart | 103 | 22.6 | 29.1 | 26.6–36.7 | 29.3 | 0 | 16 | 21.4 | 6.2 | 15.1 | 0.1 | 2.4 | 23.3 (n 2) | yes |
| ucp_create_checkout | 103 | 52.8 | 66.4 | 63.5–81.2 | 66.9 | 0 | 37 | 52.5 | 14.6 | 37.4 | 0.3 | 2.3 | 50.2 (n 2) | yes |
| ucp_complete_checkout | 103 | 163.3 | 222.4 | 193.4–253.5 | 251.2 | 0 | 123 | 171.2 | 45.8 | 123.6 | 1.3 | 2.4 | 195.4 (n 2) | no |

| run | seconds | shoppers | requests | req/s | errors | Storefront orders (webhooks / found) | UCP orders (completed / found) | server event loop busy (per process) | server CPU cores | client CPU cores | Postgres backends active / idle in transaction (mean) | load average at start → end | free memory MB at start → end |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| warmup | 10.4 | 12 | 78 | 7.5 | 0 | 6 / 6 | 6 / 6 | 22.5% | 0.289 | 0.069 | 0.71 / 0.19 | 8.3/6/4 → 7.4/5.9/4 | 9560 → 10444 |
| run1 | 30.1 | 62 | 403 | 13.4 | 0 | 31 / 31 | 31 / 31 | 37.2% | 0.409 | 0.068 | 0.5900000000000001 / 0.26 | 7.4/5.9/4 → 5.7/5.6/4 | 10446 → 10290 |
| run2 | 30.1 | 77 | 501 | 16.7 | 0 | 39 / 39 | 38 / 38 | 46.1% | 0.501 | 0.069 | 0.45999999999999996 / 0.36 | 5.7/5.6/4 → 4.5/5.3/3.9 | 10290 → 10398 |
| run3 | 30.3 | 69 | 449 | 14.8 | 0 | 35 / 35 | 34 / 34 | 37.8% | 0.41600000000000004 | 0.055 | 0.5900000000000001 / 0.27 | 4.5/5.3/3.9 → 3.8/5.1/3.9 | 10398 → 10583 |

No errors in any run, warm-up included.
