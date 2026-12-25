# The settlement price on Base against the official close

Made on 25 December 2026 with `bun run apps/replay/src/precision.ts 2026-12-23-base 2026-12-23-base-three`.

A market settles on the last round that Chainlink's feed wrote at or before the bell. A feed writes a round when the price has
moved by about 0.5%, or after 24 hours, so that round is not the exchange's closing print. This is how far apart they were, and how often
the feed made a move that it soon took back: one of those at the bell would be the settlement price.

- **Days:** every trading day on which a market could have been listed. NVDA and TSLA: 95 each, 10 August to 23 December 2026.
  PLTR: 14, from 4 December, because its feed began on 3 December. Early closes are left out. Two of NVDA's days (1 October and
  23 December) voided for a change of the token's multiplier; their prices are compared like the others.
- **Feed:** all rounds of the three proxies on Base (8453), read on the chain.
- **Official closes:** Yahoo Finance's public chart data, read on 25 December 2026, times the token's multiplier at settlement. We
  have no permission to publish that data, so the repository holds differences and counts only, and neither the closes nor the
  minute prices. Nobody compared them with a second source.
- **The dip of 9 December** (NVDA, 16:40 New York time, 5% down) came after the bell of that day and settled nothing. It was a
  move of the market: the minute prices of that minute reach lower than the feed's lowest round.

## What the prices do not show

The sample is small: 95 days, the same ones for both stocks, and one autumn. No round was seen that the market had not traded near, so nothing
here says how often a feed makes a real mistake. Nothing in the contracts would catch one below a factor of two.

## The settlement price against the official close

| Stock | Token-days | Median | 95% within | Largest | Over 0.5% |
| --- | --- | --- | --- | --- | --- |
| NVDA | 95 | 0.18% | 0.42% | 0.76% (NVDA 2026-09-30) | 1 |
| TSLA | 95 | 0.17% | 0.43% | 0.56% (TSLA 2026-12-02) | 1 |
| PLTR | 14 | 0.12% | 0.61% | 0.61% (PLTR 2026-12-14) | 1 |
| **All** | 204 | 0.17% | 0.43% | 0.76% (NVDA 2026-09-30) | 3 |

- **Settled on the other side of the strike than the official close: 0 of 204.** That still allows a true rate of 1.5% (95%, if the days were independent), and more because the stocks move together on one day.
- Ties: 35. Of these, 7 are no tie by the official close. 6 of the other days would be one by it.
- The close round against the round before it: median 0.53%, 95% within 0.70%, largest 1.14%.
- Against the round after it: median 0.52%, 95% within 0.67%, largest 2.32%.
- Largest distances: NVDA 2026-09-30 +0.76% (round 276 min before the bell), PLTR 2026-12-14 +0.61% (round 113 min before the bell), TSLA 2026-12-02 +0.56% (round 64 min before the bell), NVDA 2026-12-18 -0.50% (round 5 min before the bell), NVDA 2026-12-15 +0.50% (round 5 min before the bell).

## Short dips and spikes

A move of the feed away from the round before it, of which at least two thirds were taken back within 15 minutes of its start. Most of those in regular hours are swings of a real market soon after the open.

| At least | All | regular hours | last half hour | hour after the bell | other times |
| --- | --- | --- | --- | --- | --- |
| 1% | 113 | 66 | 2 | 9 | 36 |
| 2% | 18 | 6 | 1 | 5 | 6 |
| 3% | 6 | 1 | 0 | 3 | 2 |

In the last half hour before the bell the price stood away by such a move of 1% or more for 1466 s, and by one of 2% or more for 266 s, of 367200 s.

Where minute prices of the market were at hand, 1501 rounds could be held against what the market traded at in that minute and the three before: 0 lay more than 0.5% outside of it. For 271 rounds there was no trade to compare with, most of them at night.

Every one of 1% or more, New York time:

| Stock | From | Peak | Back | Move | Before, peak, back | When |
| --- | --- | --- | --- | --- | --- | --- |
| TSLA | 2026-08-17 15:26:11 | 15:26:11 | 15:28:11 | +1.36% | 340.60, 345.21, 341.05 | regular hours |
| TSLA | 2026-08-21 10:26:53 | 10:28:53 | 10:36:23 | +1.22% | 356.80, 361.15, 357.01 | regular hours |
| TSLA | 2026-08-26 09:29:47 | 09:31:45 | 09:40:17 | -1.05% | 347.03, 343.37, 346.39 | other times |
| TSLA | 2026-08-26 09:44:17 | 09:46:17 | 09:51:17 | +1.11% | 346.39, 350.24, 347.21 | regular hours |
| NVDA | 2026-08-26 16:21:17 | 16:22:17 | 16:24:47 | -3.09% | 210.46, 203.96, 208.45 | hour after the bell |
| NVDA | 2026-08-26 16:26:47 | 16:32:19 | 16:40:49 | -1.33% | 208.45, 205.67, 207.94 | hour after the bell |
| NVDA | 2026-08-27 09:30:53 | 09:33:23 | 09:35:53 | +1.08% | 221.99, 224.38, 221.31 | regular hours |
| TSLA | 2026-09-01 09:38:07 | 09:41:37 | 09:48:37 | -1.06% | 357.63, 353.82, 357.75 | regular hours |
| TSLA | 2026-09-02 09:22:29 | 09:28:29 | 09:31:59 | +1.13% | 357.08, 361.11, 356.29 | other times |
| TSLA | 2026-09-03 09:48:07 | 09:51:05 | 09:54:35 | +1.10% | 373.90, 378.02, 375.21 | regular hours |
| TSLA | 2026-09-03 09:59:05 | 10:01:07 | 10:09:37 | -1.23% | 375.21, 370.60, 375.28 | regular hours |
| TSLA | 2026-09-08 09:30:39 | 09:34:39 | 09:43:11 | +1.38% | 356.08, 360.99, 356.82 | regular hours |
| TSLA | 2026-09-11 09:39:53 | 09:42:23 | 09:53:53 | +1.10% | 364.21, 368.21, 365.03 | regular hours |
| TSLA | 2026-09-14 09:30:51 | 09:32:51 | 09:42:51 | +2.16% | 359.27, 367.05, 360.30 | regular hours |
| TSLA | 2026-09-17 09:28:21 | 09:33:21 | 09:38:51 | +1.37% | 364.33, 369.31, 364.19 | other times |
| TSLA | 2026-09-21 09:30:55 | 09:33:25 | 09:39:25 | +1.44% | 370.68, 376.02, 372.14 | regular hours |
| TSLA | 2026-09-23 09:26:31 | 09:31:03 | 09:37:01 | +1.32% | 377.90, 382.90, 378.99 | other times |
| TSLA | 2026-09-25 09:02:03 | 09:04:03 | 09:06:33 | -1.05% | 381.02, 377.02, 381.92 | other times |
| TSLA | 2026-09-25 09:27:03 | 09:30:33 | 09:32:03 | +1.04% | 381.92, 385.90, 382.69 | other times |
| TSLA | 2026-09-25 09:45:33 | 09:55:35 | 09:59:35 | +1.39% | 371.46, 376.61, 372.50 | regular hours |
| TSLA | 2026-10-16 09:37:31 | 09:47:01 | 09:51:31 | +1.20% | 365.39, 369.77, 365.28 | regular hours |
| TSLA | 2026-10-16 10:00:31 | 10:07:31 | 10:11:03 | +1.09% | 365.28, 369.28, 366.56 | regular hours |
| TSLA | 2026-10-19 09:28:19 | 09:32:49 | 09:38:49 | +1.14% | 355.90, 359.95, 357.15 | other times |
| TSLA | 2026-10-21 17:30:15 | 17:35:17 | 17:36:47 | +1.65% | 384.07, 390.40, 385.78 | other times |
| TSLA | 2026-10-21 17:39:47 | 17:42:17 | 17:43:17 | -1.05% | 381.39, 377.38, 380.61 | other times |
| TSLA | 2026-10-22 11:17:51 | 11:25:21 | 11:31:51 | +1.32% | 381.36, 386.39, 382.39 | regular hours |
| TSLA | 2026-10-23 09:39:05 | 09:42:35 | 09:46:05 | +1.31% | 370.44, 375.28, 370.19 | regular hours |
| TSLA | 2026-11-02 09:31:31 | 09:36:31 | 09:42:01 | +1.14% | 405.57, 410.19, 405.52 | regular hours |
| TSLA | 2026-11-04 09:26:55 | 09:32:55 | 09:40:55 | -1.12% | 380.77, 376.50, 381.76 | other times |
| NVDA | 2026-11-04 09:28:15 | 09:34:15 | 09:37:47 | -1.28% | 204.70, 202.07, 204.31 | other times |
| NVDA | 2026-11-04 09:41:47 | 09:44:47 | 09:55:17 | +1.15% | 204.31, 206.66, 204.25 | regular hours |
| TSLA | 2026-11-05 09:51:53 | 09:55:23 | 10:03:25 | -1.03% | 350.43, 346.84, 349.38 | regular hours |
| NVDA | 2026-11-05 10:20:17 | 10:24:17 | 10:29:47 | -1.23% | 187.37, 185.06, 186.67 | regular hours |
| TSLA | 2026-11-05 10:52:25 | 10:53:25 | 10:56:55 | -1.08% | 344.60, 340.87, 344.69 | regular hours |
| NVDA | 2026-11-05 18:11:31 | 18:19:31 | 18:26:31 | -1.48% | 181.82, 179.14, 181.19 | other times |
| NVDA | 2026-11-09 09:19:16 | 09:30:47 | 09:33:17 | -2.88% | 175.87, 170.81, 174.40 | other times |
| NVDA | 2026-11-11 09:33:39 | 09:39:10 | 09:43:40 | +1.03% | 173.13, 174.91, 172.82 | regular hours |
| NVDA | 2026-11-11 16:58:24 | 17:00:24 | 17:01:54 | -1.11% | 170.26, 168.37, 169.84 | hour after the bell |
| NVDA | 2026-11-11 17:29:25 | 17:29:25 | 17:30:25 | -1.56% | 160.38, 157.87, 160.52 | other times |
| NVDA | 2026-11-11 17:33:25 | 17:39:26 | 17:44:55 | +1.57% | 159.39, 161.89, 159.78 | other times |
| NVDA | 2026-11-11 18:11:26 | 18:13:26 | 18:23:27 | -1.37% | 159.91, 157.71, 159.83 | other times |
| NVDA | 2026-11-12 08:48:57 | 08:48:57 | 08:49:27 | -1.63% | 158.60, 156.02, 158.15 | other times |
| NVDA | 2026-11-12 09:21:28 | 09:31:28 | 09:31:58 | -2.23% | 152.44, 149.04, 152.51 | other times |
| NVDA | 2026-11-12 09:32:28 | 09:32:28 | 09:32:58 | +1.25% | 152.51, 154.41, 153.04 | regular hours |
| NVDA | 2026-11-12 09:40:59 | 09:42:29 | 09:45:29 | +1.62% | 159.18, 161.76, 159.55 | regular hours |
| NVDA | 2026-11-12 09:51:59 | 09:58:59 | 10:02:29 | +1.10% | 160.93, 162.70, 160.95 | regular hours |
| NVDA | 2026-11-12 10:19:30 | 10:25:30 | 10:32:31 | +1.74% | 162.86, 165.70, 163.65 | regular hours |
| TSLA | 2026-11-12 15:09:38 | 15:15:08 | 15:22:08 | -1.07% | 397.83, 393.60, 398.40 | regular hours |
| TSLA | 2026-11-13 09:34:14 | 09:38:14 | 09:47:45 | -2.43% | 400.25, 390.53, 397.79 | regular hours |
| TSLA | 2026-11-16 09:31:17 | 09:35:16 | 09:37:46 | -1.56% | 389.43, 383.35, 387.60 | regular hours |
| NVDA | 2026-11-16 09:39:18 | 09:44:19 | 09:48:49 | +1.43% | 160.21, 162.51, 160.70 | regular hours |
| NVDA | 2026-11-17 16:20:58 | 16:20:58 | 16:21:28 | +1.60% | 158.88, 161.42, 159.00 | hour after the bell |
| NVDA | 2026-11-17 16:29:58 | 16:30:29 | 16:35:58 | +1.42% | 159.00, 161.25, 158.70 | hour after the bell |
| NVDA | 2026-11-17 16:52:29 | 17:04:59 | 17:06:30 | -2.08% | 158.63, 155.32, 158.51 | hour after the bell |
| NVDA | 2026-11-17 17:10:59 | 17:16:30 | 17:25:00 | -1.70% | 159.69, 156.98, 159.36 | other times |
| TSLA | 2026-11-18 09:28:42 | 09:30:42 | 09:32:12 | +1.48% | 382.27, 387.93, 384.09 | other times |
| NVDA | 2026-11-20 09:40:21 | 09:41:21 | 09:54:51 | -1.03% | 140.91, 139.46, 141.04 | regular hours |
| NVDA | 2026-11-20 14:49:02 | 14:54:32 | 14:56:32 | -1.68% | 129.72, 127.55, 129.20 | regular hours |
| NVDA | 2026-11-20 15:12:32 | 15:15:33 | 15:21:33 | -1.18% | 128.36, 126.85, 127.87 | regular hours |
| NVDA | 2026-11-20 15:31:03 | 15:36:04 | 15:46:03 | -1.27% | 128.55, 126.92, 128.59 | last half hour |
| NVDA | 2026-11-20 15:50:34 | 15:55:34 | 16:03:34 | -2.32% | 128.59, 125.61, 127.68 | last half hour |
| NVDA | 2026-11-23 08:57:54 | 09:04:25 | 09:08:55 | +6.47% | 155.18, 165.22, 158.19 | other times |
| NVDA | 2026-11-23 09:17:55 | 09:28:56 | 09:30:56 | +4.20% | 162.02, 168.82, 163.30 | other times |
| NVDA | 2026-11-23 09:33:26 | 09:41:26 | 09:43:56 | -3.51% | 163.30, 157.57, 161.58 | regular hours |
| TSLA | 2026-11-23 09:37:20 | 09:38:19 | 09:43:19 | +1.10% | 384.54, 388.76, 384.73 | regular hours |
| NVDA | 2026-11-23 09:56:56 | 10:00:28 | 10:03:57 | +2.91% | 164.63, 169.42, 166.14 | regular hours |
| NVDA | 2026-11-23 10:06:27 | 10:09:57 | 10:12:57 | -1.40% | 167.49, 165.15, 166.86 | regular hours |
| NVDA | 2026-11-23 10:21:28 | 10:26:28 | 10:33:27 | +1.51% | 168.79, 171.34, 169.27 | regular hours |
| NVDA | 2026-11-24 04:05:07 | 04:13:07 | 04:16:37 | +1.16% | 158.23, 160.06, 158.31 | other times |
| NVDA | 2026-11-24 09:28:17 | 09:30:47 | 09:31:48 | +1.45% | 157.51, 159.79, 157.58 | other times |
| NVDA | 2026-11-24 10:06:19 | 10:11:20 | 10:14:49 | -1.09% | 155.31, 153.61, 155.28 | regular hours |
| TSLA | 2026-11-24 10:25:40 | 10:28:40 | 10:34:10 | -1.11% | 380.94, 376.72, 380.70 | regular hours |
| NVDA | 2026-11-25 12:14:13 | 12:18:42 | 12:24:12 | +1.43% | 143.65, 145.70, 144.05 | regular hours |
| TSLA | 2026-11-27 09:34:30 | 09:36:00 | 09:41:01 | -1.33% | 389.96, 384.76, 390.45 | regular hours |
| NVDA | 2026-11-27 09:46:39 | 09:48:39 | 09:58:10 | -1.52% | 147.80, 145.55, 147.34 | regular hours |
| NVDA | 2026-11-27 10:00:10 | 10:05:39 | 10:12:10 | -1.20% | 147.34, 145.58, 147.23 | regular hours |
| NVDA | 2026-11-30 09:30:41 | 09:31:42 | 09:40:14 | +1.79% | 147.03, 149.66, 147.57 | regular hours |
| TSLA | 2026-11-30 09:32:58 | 09:32:58 | 09:36:29 | -1.06% | 413.24, 408.85, 412.30 | regular hours |
| NVDA | 2026-12-01 09:35:17 | 09:36:49 | 09:49:49 | -1.26% | 158.72, 156.72, 158.42 | regular hours |
| NVDA | 2026-12-01 09:56:19 | 09:58:49 | 10:03:49 | +1.23% | 157.62, 159.55, 157.85 | regular hours |
| NVDA | 2026-12-02 09:58:55 | 10:01:25 | 10:11:55 | -1.20% | 152.27, 150.44, 151.87 | regular hours |
| NVDA | 2026-12-03 10:20:44 | 10:24:45 | 10:32:14 | -1.33% | 149.75, 147.77, 149.60 | regular hours |
| NVDA | 2026-12-04 09:01:00 | 09:01:00 | 09:05:00 | -1.17% | 140.93, 139.28, 141.17 | other times |
| TSLA | 2026-12-04 09:30:48 | 09:30:48 | 09:44:49 | +1.06% | 418.81, 423.27, 418.02 | regular hours |
| PLTR | 2026-12-04 09:31:08 | 09:36:36 | 09:45:37 | +2.30% | 179.50, 183.63, 180.13 | regular hours |
| NVDA | 2026-12-04 09:52:04 | 09:57:32 | 10:00:32 | +1.32% | 138.96, 140.80, 139.04 | regular hours |
| PLTR | 2026-12-04 09:52:08 | 09:57:38 | 10:05:40 | +1.37% | 178.85, 181.31, 178.86 | regular hours |
| NVDA | 2026-12-04 16:46:45 | 16:47:46 | 16:53:15 | -2.08% | 137.26, 134.41, 136.36 | hour after the bell |
| NVDA | 2026-12-06 20:05:21 | 20:07:21 | 20:18:21 | -1.03% | 137.00, 135.59, 137.01 | other times |
| TSLA | 2026-12-07 06:49:02 | 06:49:02 | 06:49:31 | -1.24% | 373.27, 368.63, 372.59 | other times |
| TSLA | 2026-12-07 06:54:01 | 06:54:31 | 07:01:02 | +1.36% | 372.59, 377.65, 372.37 | other times |
| TSLA | 2026-12-07 07:03:31 | 07:05:31 | 07:13:02 | +1.10% | 372.37, 376.46, 373.35 | other times |
| TSLA | 2026-12-07 09:31:37 | 09:39:07 | 09:43:37 | -1.63% | 364.74, 358.79, 363.23 | regular hours |
| NVDA | 2026-12-07 09:32:20 | 09:37:19 | 09:42:19 | -1.65% | 129.47, 127.34, 129.00 | regular hours |
| TSLA | 2026-12-08 09:30:36 | 09:32:05 | 09:43:05 | -1.52% | 360.44, 354.95, 358.91 | regular hours |
| PLTR | 2026-12-08 09:49:30 | 09:50:30 | 10:02:31 | +1.27% | 183.92, 186.26, 184.19 | regular hours |
| NVDA | 2026-12-09 09:21:48 | 09:28:18 | 09:36:48 | -1.68% | 132.41, 130.18, 133.36 | other times |
| NVDA | 2026-12-09 16:40:33 | 16:40:33 | 16:42:04 | -5.18% | 132.56, 125.69, 132.21 | hour after the bell |
| NVDA | 2026-12-09 16:42:33 | 16:45:03 | 16:57:04 | +3.37% | 132.21, 136.66, 133.13 | hour after the bell |
| NVDA | 2026-12-10 09:19:07 | 09:29:07 | 09:31:37 | -1.07% | 131.91, 130.50, 132.32 | other times |
| PLTR | 2026-12-10 10:43:26 | 10:46:26 | 10:58:26 | +1.04% | 186.05, 187.99, 185.84 | regular hours |
| TSLA | 2026-12-11 09:31:08 | 09:33:38 | 09:40:38 | +1.45% | 345.86, 350.87, 347.04 | regular hours |
| PLTR | 2026-12-14 09:28:19 | 09:30:48 | 09:33:18 | -1.18% | 180.24, 178.12, 180.41 | other times |
| PLTR | 2026-12-14 09:56:49 | 09:59:20 | 10:11:20 | -1.19% | 181.44, 179.28, 181.19 | regular hours |
| TSLA | 2026-12-15 09:21:36 | 09:30:36 | 09:31:06 | +1.12% | 372.28, 376.45, 373.45 | other times |
| PLTR | 2026-12-15 09:32:43 | 09:34:42 | 09:41:13 | -1.20% | 178.17, 176.03, 178.24 | regular hours |
| TSLA | 2026-12-16 09:31:14 | 09:32:14 | 09:42:44 | -1.36% | 369.22, 364.19, 368.16 | regular hours |
| NVDA | 2026-12-18 09:25:33 | 09:28:34 | 09:32:04 | +1.48% | 135.81, 137.82, 135.98 | other times |
| PLTR | 2026-12-18 10:22:13 | 10:25:42 | 10:33:43 | +1.37% | 203.43, 206.22, 203.97 | regular hours |
| NVDA | 2026-12-21 09:25:45 | 09:28:45 | 09:33:45 | +1.07% | 143.56, 145.09, 143.72 | other times |
| TSLA | 2026-12-21 09:31:06 | 09:31:36 | 09:42:37 | +1.25% | 399.55, 404.55, 399.34 | regular hours |
| PLTR | 2026-12-21 09:38:21 | 09:38:21 | 09:50:22 | +1.07% | 208.40, 210.63, 208.39 | regular hours |
| TSLA | 2026-12-22 09:28:24 | 09:30:24 | 09:42:25 | -1.45% | 390.44, 384.78, 388.84 | other times |

## How often a strike at the price ends in a tie, over five years

Made with `bun run apps/replay/src/tie-rate.ts 2026-12-23-base 2026-12-23-base-three`, on the same source of closes, five years of them. Only
counts and rates are stored here.

- **The rule:** the strike is the exchange's close of the day before, and a day counts as a tie when its close lies within 0.5% of
  that strike, by the same function that the settlement's reference uses. The rates in bold leave the strike unrounded. Closes from before a split are
  adjusted, so they are not the prices of that time and cannot be rounded to a step of 0.50 as they stand. The column beside them takes
  each day's change from the price level of the datasets' last day, with the strike rounded to 0.50: the step changes the rate by
  a fifth of a point at most.
- **How sure:** about two points to each side for each stock, if the next years are like these. Single years lie between 6% and 18%.
- **Not the same as a market:** a market takes its strike from the feed's last round 420 seconds after the bell and settles on the
  feed's last round at the next bell. Each of them can be about 0.5% from the exchange's close. On Base's days that made little
  difference: 35 ties by the feed, and 34 by the exchange's close on the same strikes.
- **Why Base's days show more, 35 of 204 (17.2%):** mostly chance, as far as this can tell. The table counts 202 markets,
  because two of NVDA's days voided as a whole. The five years expect 28 ties on them, and 35 or more come up about one time in nine. All of
  the surplus is TSLA's: 22 against 14, which chance alone gives in 1.5% of the cases. TSLA stands out as one of three stocks, and nothing about
  its strike explains it: rounding moves that by 0.07% at most. A change in how TSLA trades cannot be ruled out.
- **The volatility model** takes a day's move for normally distributed, with the volatility that sets the opening prices. It fits NVDA
  and expects too few ties of TSLA and PLTR, whose prices stay near the last close more often than that.

The days from 2021 to 2026, all of them before the datasets' earliest day, 2026-08-10. The step of 0.50 is taken at the price of the datasets' last day.

| Stock | Trading days | Period | Ties | Rate | 95% interval | Rate with the step of 0.50 | The volatility model |
| --- | --- | --- | --- | --- | --- | --- | --- |
| NVDA | 1157 | 2021-12-28 to 2026-08-07 | 159 | **13.7%** | 11.9% to 15.8% | 13.7% | 13.2% |
| TSLA | 1157 | 2021-12-28 to 2026-08-07 | 167 | **14.4%** | 12.5% to 16.6% | 14.6% | 10.5% |
| PLTR | 1157 | 2021-12-28 to 2026-08-07 | 152 | **13.1%** | 11.3% to 15.2% | 13.3% | 9.7% |

The days of the datasets, without those that voided as a whole:

| Stock | Markets | Ties | Rate | 95% interval | Expected by the five years | Chance of so many or more |
| --- | --- | --- | --- | --- | --- | --- |
| NVDA | 93 | 11 | 11.8% | 6.7% to 20.0% | 12.8 | 74.8% |
| TSLA | 95 | 22 | 23.2% | 15.8% to 32.6% | 13.7 | 1.5% |
| PLTR | 14 | 2 | 14.3% | 4.0% to 39.9% | 1.8 | 56.6% |
| **All** | 202 | 35 | 17.3% | 12.7% to 23.1% | 28.3 | 10.8% |

## Data

- `2026-12-23-base`: sha256 of its `manifest.json` `aad40547d4f0f54ce2b276925a983e7107df92af359096b2b6dd942e47ed8aca`
- `2026-12-23-base-three`: sha256 of its `manifest.json` `195e2f975160a60d886abfac861c2c023ebb5512fe6f9f8079cf118dd2cd4639`
