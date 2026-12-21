### Concurrency 16, 50 shops, 50000 SKUs

3 timed runs of 60 s after a 30 s warm-up; 3 without any error (only those count). Cells are the median over the counted runs; "p95 range" is the lowest and highest run.

| operation | requests | p50 ms | p95 ms | p95 range | p99 ms | errors | statements | server ms (mean) | engine ms | db ms | pool wait ms | outside handler ms | large shop p95 | within 150 ms p95 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|:-:|
| sf_search | 550 | 237.8 | 413 | 378.7–432.4 | 5944.1 | 0 | 12 | 347.9 | 12.2 | 208 | 120.2 | 10.1 | 6319.5 (n 12) | no |
| sf_cart_create | 550 | 210.3 | 326.3 | 323.4–342.8 | 594.8 | 0 | 25 | 215 | 13.4 | 127.6 | 71.8 | 9.3 | 237.9 (n 12) | no |
| sf_cart_lines_add | 550 | 202.4 | 313.1 | 286–322.8 | 362.7 | 0 | 24 | 199.4 | 14.7 | 110.2 | 74.6 | 9.6 | 215.1 (n 12) | no |
| sf_cart_lines_update | 550 | 197.9 | 293.2 | 291.5–323.6 | 440.8 | 0 | 23 | 196.1 | 14.2 | 110.7 | 71.1 | 9.2 | 336.7 (n 12) | no |
| sf_cart_get | 550 | 182.6 | 297.9 | 272.4–299.3 | 391.7 | 0 | 22 | 182.4 | 12.8 | 100.7 | 68.9 | 9.8 | 231.3 (n 12) | no |
| sf_checkout_start | 550 | 423.4 | 623.2 | 618.5–659.3 | 892.6 | 0 | 38 | 433.2 | 29 | 193.8 | 208 | 9.1 | 685.3 (n 12) | no |
| sf_webhook | 550 | 685.1 | 1087.9 | 1031.6–1146.6 | 1344.6 | 0 | 97 | 698.6 | 42.1 | 486.7 | 169.8 | 10 | 807.5 (n 12) | no |
| ucp_search_catalog | 551 | 327.3 | 589.4 | 494.9–663.1 | 1267.4 | 0 | 14 | 365.3 | 17.3 | 123.1 | 217.7 | 9.9 | 1984.2 (n 15) | no |
| ucp_create_cart | 551 | 247.4 | 393.8 | 359–406.5 | 613.2 | 0 | 19 | 253.6 | 18.7 | 111.4 | 119.2 | 10 | 291.7 (n 15) | no |
| ucp_update_cart | 551 | 440.9 | 637.4 | 610–728.5 | 757.3 | 0 | 48 | 460.9 | 28.1 | 266.3 | 162.6 | 9.1 | 554.9 (n 15) | no |
| ucp_get_cart | 551 | 189.1 | 286.9 | 267.5–289.2 | 396.8 | 0 | 15 | 191.6 | 16.7 | 85.7 | 89.3 | 8.8 | 286.9 (n 15) | no |
| ucp_create_checkout | 551 | 427.8 | 643.1 | 611.6–666.3 | 849.7 | 0 | 41 | 439.9 | 25.5 | 230.3 | 185.8 | 9.2 | 613.9 (n 15) | no |
| ucp_complete_checkout | 551 | 1200.6 | 1662.4 | 1554.3–1929.4 | 2237.6 | 0 | 147 | 1229.9 | 59.5 | 799.1 | 371.3 | 9.3 | 1469.6 (n 15) | no |

| run | seconds | shoppers | requests | req/s | errors | Storefront orders (webhooks / found) | UCP orders (completed / found) | server event loop busy (per process) | server CPU cores | client CPU cores | Postgres backends active / idle in transaction (mean) | load average at start → end | free memory MB at start → end |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| warmup | 35.9 | 174 | 1131 | 31.5 | 0 | 87 / 87 | 87 / 87 | 89.9% | 1.048 | 0.115 | 1.54 / 5.37 | 4/3.2/3.2 → 4.6/3.4/3.3 | 11071 → 10823 |
| run1 | 61.5 | 357 | 2320 | 37.7 | 0 | 178 / 178 | 179 / 179 | 99.8% | 1.102 | 0.12300000000000001 | 1.8699999999999999 / 5.82 | 4.6/3.4/3.3 → 5.2/3.7/3.4 | 10823 → 10645 |
| run2 | 65.4 | 361 | 2346 | 35.9 | 0 | 180 / 180 | 181 / 181 | 94.4% | 1.044 | 0.102 | 2.08 / 5.29 | 5.2/3.7/3.4 → 6.8/4.5/3.7 | 10645 → 10531 |
| run3 | 61.5 | 383 | 2490 | 40.5 | 0 | 192 / 192 | 191 / 191 | 99.7% | 1.095 | 0.10099999999999999 | 1.86 / 5.84 | 6.8/4.5/3.7 → 5.7/4.6/3.7 | 10531 → 10521 |

No errors in any run, warm-up included.

### Experiment: concurrency 16 over two server processes (not the product's configuration)

3 timed runs of 30 s after a 10 s warm-up; 3 without any error (only those count). Cells are the median over the counted runs; "p95 range" is the lowest and highest run.

| operation | requests | p50 ms | p95 ms | p95 range | p99 ms | errors | statements | server ms (mean) | engine ms | db ms | pool wait ms | outside handler ms | large shop p95 | within 150 ms p95 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|:-:|
| sf_search | 491 | 151.1 | 270 | 206.8–485 | 9671.4 | 0 | 12 | 379.9 | 8.7 | 364.8 | 5.4 | 8.4 | 9975.9 (n 10) | no |
| sf_cart_create | 491 | 113 | 211.1 | 196.9–268 | 336.8 | 0 | 26 | 119 | 10.2 | 107.5 | 2.2 | 7.1 | 101.1 (n 10) | no |
| sf_cart_lines_add | 491 | 113.1 | 179.7 | 161.9–193.5 | 244.2 | 0 | 24 | 110.9 | 10.9 | 97.2 | 2.6 | 6.9 | 121.1 (n 10) | no |
| sf_cart_lines_update | 491 | 109.5 | 185.5 | 156–193.5 | 283.4 | 0 | 24 | 111 | 10.5 | 98.2 | 2.3 | 7 | 119.8 (n 10) | no |
| sf_cart_get | 491 | 101.1 | 157 | 139.4–177.5 | 191.8 | 0 | 22 | 97.8 | 9.2 | 86.2 | 2.3 | 7.2 | 139 (n 10) | no |
| sf_checkout_start | 491 | 175.2 | 260.7 | 255.3–329.7 | 310.3 | 0 | 38 | 175.3 | 15.9 | 156.5 | 3.1 | 6.3 | 187.7 (n 10) | no |
| sf_webhook | 491 | 421.9 | 672.3 | 604.7–689.7 | 847.2 | 0 | 96 | 425.5 | 29.3 | 393.9 | 2.3 | 6.7 | 431.8 (n 10) | no |
| ucp_search_catalog | 496 | 145.8 | 411.4 | 234.3–545.2 | 1930.8 | 0 | 14 | 212.3 | 11.7 | 181.7 | 12.7 | 8.6 | 2370 (n 17) | no |
| ucp_create_cart | 496 | 105 | 250.5 | 206.7–268.7 | 409.3 | 0 | 20 | 116.7 | 10.3 | 104.1 | 2.2 | 6.9 | 273.6 (n 17) | no |
| ucp_update_cart | 496 | 230.4 | 331.3 | 323.4–439.7 | 453.6 | 0 | 49 | 231.6 | 18.6 | 211.2 | 1.9 | 6.2 | 311.1 (n 17) | no |
| ucp_get_cart | 496 | 82.5 | 145 | 140–160.8 | 203.5 | 0 | 17 | 79.8 | 7.4 | 71.5 | 1.1 | 6.3 | 134.8 (n 17) | yes |
| ucp_create_checkout | 496 | 187.3 | 392.9 | 355.5–393.3 | 465.9 | 0 | 42 | 206.2 | 16.2 | 186.8 | 2.6 | 6.2 | 243.5 (n 17) | no |
| ucp_complete_checkout | 496 | 651.6 | 902.8 | 834–1116.6 | 1348.9 | 0 | 147 | 658 | 51 | 604.1 | 5.1 | 6.7 | 840.9 (n 17) | no |

| run | seconds | shoppers | requests | req/s | errors | Storefront orders (webhooks / found) | UCP orders (completed / found) | server event loop busy (per process) | server CPU cores | client CPU cores | Postgres backends active / idle in transaction (mean) | load average at start → end | free memory MB at start → end |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| warmup | 12 | 91 | 592 | 49.5 | 0 | 46 / 46 | 45 / 45 | 94.4%, 91.2% | 2.228 | 0.205 | 4.34 / 7.029999999999999 | 2.1/3.5/3.5 → 4.1/3.9/3.6 | 10789 → 10511 |
| run1 | 32.5 | 324 | 2105 | 64.7 | 0 | 161 / 161 | 163 / 163 | 93%, 92% | 2.16 | 0.14800000000000002 | 4.6 / 7.15 | 4.1/3.9/3.6 → 7/4.7/3.9 | 10511 → 10277 |
| run2 | 31.5 | 311 | 2021 | 64.2 | 0 | 155 / 155 | 156 / 156 | 94.7%, 95.2% | 2.198 | 0.14 | 4.970000000000001 / 7.38 | 7/4.7/3.9 → 9.1/5.4/4.1 | 10277 → 10147 |
| run3 | 30.7 | 352 | 2287 | 74.4 | 0 | 175 / 175 | 177 / 177 | 99%, 97.3% | 2.242 | 0.147 | 4.18 / 8.09 | 9.1/5.4/4.1 → 10.4/6.1/4.4 | 10147 → 10034 |

No errors in any run, warm-up included.

### Service time: concurrency 1, same catalogue

3 timed runs of 30 s after a 10 s warm-up; 3 without any error (only those count). Cells are the median over the counted runs; "p95 range" is the lowest and highest run.

| operation | requests | p50 ms | p95 ms | p95 range | p99 ms | errors | statements | server ms (mean) | engine ms | db ms | pool wait ms | outside handler ms | large shop p95 | within 150 ms p95 |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|:-:|
| sf_search | 82 | 71.4 | 140.3 | 112.8–165.2 | 5146 | 0 | 12 | 231.8 | 9.3 | 220.6 | 2.5 | 2.5 | 5324.7 (n 2) | yes |
| sf_cart_create | 82 | 36.2 | 64.8 | 48–93.4 | 119.4 | 0 | 23 | 40.1 | 10.5 | 28.4 | 1.2 | 2.5 | 40.2 (n 2) | yes |
| sf_cart_lines_add | 82 | 37 | 59 | 47.1–119.6 | 109.6 | 0 | 23 | 38.9 | 11.2 | 26.4 | 1.3 | 2.6 | 41.2 (n 2) | yes |
| sf_cart_lines_update | 82 | 36.5 | 70.4 | 48.9–110.4 | 85 | 0 | 23 | 37.5 | 10.8 | 25.4 | 1.2 | 2.6 | 45.7 (n 2) | yes |
| sf_cart_get | 82 | 33.9 | 50.7 | 41.5–116 | 54.7 | 0 | 21 | 32.9 | 9.4 | 22.2 | 1.3 | 2.9 | 40.6 (n 2) | yes |
| sf_checkout_start | 82 | 53.2 | 83.2 | 66.7–164.7 | 134.8 | 0 | 41 | 55.8 | 16.7 | 38.7 | 0.4 | 2.5 | 55.7 (n 2) | yes |
| sf_webhook | 82 | 136.2 | 231.3 | 149.3–331.9 | 394.1 | 0 | 95 | 152.3 | 36.3 | 115.5 | 0.5 | 2.8 | 151.9 (n 2) | no |
| ucp_search_catalog | 79 | 65.5 | 139.6 | 114.4–161.5 | 1238.5 | 0 | 15 | 102.7 | 6.7 | 92.3 | 2 | 4.8 | 1238.5 (n 3) | yes |
| ucp_create_cart | 79 | 34.5 | 56 | 39.9–77.6 | 73.8 | 0 | 20 | 35.1 | 9.6 | 25.3 | 0.3 | 2.5 | 36.2 (n 3) | yes |
| ucp_update_cart | 79 | 71.9 | 107.9 | 92.7–263.1 | 133 | 0 | 49 | 76.6 | 20.8 | 55.5 | 0.3 | 2.5 | 71 (n 3) | yes |
| ucp_get_cart | 79 | 26.4 | 42.9 | 35.5–72.3 | 46.1 | 0 | 17 | 26.3 | 7.4 | 18.6 | 0.2 | 2.4 | 24.6 (n 3) | yes |
| ucp_create_checkout | 79 | 59.3 | 119.5 | 82.1–269.9 | 216.1 | 0 | 39 | 68.6 | 17.9 | 50.3 | 0.4 | 2.5 | 50.7 (n 3) | yes |
| ucp_complete_checkout | 79 | 205.2 | 542.9 | 257.1–720.6 | 625.6 | 0 | 139 | 245.1 | 59.1 | 184.3 | 1.7 | 2.7 | 217.2 (n 3) | no |

| run | seconds | shoppers | requests | req/s | errors | Storefront orders (webhooks / found) | UCP orders (completed / found) | server event loop busy (per process) | server CPU cores | client CPU cores | Postgres backends active / idle in transaction (mean) | load average at start → end | free memory MB at start → end |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| warmup | 14.6 | 19 | 124 | 8.5 | 0 | 10 / 10 | 9 / 9 | 31.7% | 0.405 | 0.073 | 0.65 / 0.21000000000000002 | 5.6/4.6/3.8 → 4.8/4.4/3.7 | 10480 → 10646 |
| run1 | 30.2 | 49 | 319 | 10.6 | 0 | 25 / 25 | 24 / 24 | 39.8% | 0.48700000000000004 | 0.063 | 0.53 / 0.32 | 4.8/4.4/3.7 → 3.7/4.2/3.7 | 10646 → 10935 |
| run2 | 34.6 | 65 | 423 | 12.2 | 0 | 33 / 33 | 32 / 32 | 40.8% | 0.496 | 0.057999999999999996 | 0.5900000000000001 / 0.26 | 3.7/4.2/3.7 → 2.8/3.9/3.6 | 10935 → 11011 |
| run3 | 30.1 | 47 | 306 | 10.2 | 0 | 24 / 24 | 23 / 23 | 46% | 0.607 | 0.068 | 0.42000000000000004 / 0.4 | 2.8/3.9/3.6 → 2.8/3.8/3.6 | 11011 → 10943 |

No errors in any run, warm-up included.
