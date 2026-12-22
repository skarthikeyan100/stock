# Thoughts to revisit

Open ideas about the trading strategies, with the evidence seen when each came up. None is approved for building unless it says so. All times are IST. Check the current code and `config.yml` before relying on a rule described here.

## Background (as of 2026-12-14)

- Strategies: `SimpleContinuousStrategy` and `DoubledSimpleContinuousStrategy` buy NIFTY weekly options (expiry 2026-12-15, the next day; lot 65) on brokers kite and Breeze. ANT and Prism ran SimpleContinuous in the morning only.
- Root = the first leg. Hedge = an opposite-side (CE/PE) leg bought against an open leg that fell, or one bought after a hedge sells while that leg is still open.
- Each leg gets a resting sell above its buy price. `completeStop` 60 closes a leg 60 points below its buy. `stop` 10 is the fall that triggers a hedge.
- Doubled hedge ladder against one open leg: step 1, 2, 3, 4 buys 2 x step x 65 = 130, 260, 390, 520, with targets +10, +8, +6, +4; later steps stay at 520, +4.
- `onePositionPerSide`: never two open legs on one side (two CE or two PE).
- PCR = PE open interest / CE open interest (strikes within 300 of spot). Above 1 favours PE, otherwise CE.
- Surplus = total bid quantity minus total ask quantity, for the CE at the strike at or above spot and the PE at the strike at or below; the larger positive side is favoured.
- Where the data is: `logs/orchestrator-2026-12-14.log`; Mongo db `stocks`, `tickHistory` (key like `NIFTY|2026-12-15|25900|PE`, `t` epoch ms, `ltp`) and `niftyTicks` (`ts`, `ltp`). Labels like L3 / L13 are leg ids in `.DoubledSimpleContinuousStrategy.<userId>.json`.

## 2026-12-14: first-leg entry signal (PCR and order-book surplus)

Question: should entry use PCR alone, or the change from the previous reading (like candles), and the same for surplus?

Options:
- PCR alone.
- PCR change: compare this reading with the previous one (direction of movement, not the level above / below 1).
- Surplus change: compare CE and PE surplus with the previous reading (which side is gaining, not which is larger).

What was seen that day (orchestrator log, 10:00-13:00):
- **Changed at 13:34 that day:** entry now uses surplus only (block key `entryUsesPcr`, default false; true restores the agreement rule). **PCR is required again from the evening of that day** (`entryUsesPcr` now defaults to true). The observations below are from before the 13:34 change.
- Entry needed PCR and surplus to agree. PCR stayed below 1 all day (0.58 to 0.95), so it always favoured CE.
- Surplus favoured PE almost throughout; CE led only momentarily at 10:11:39 and 10:16:12.
- From 12:11:53 to 13:00:53 the two never agreed, so no new first leg, although the PE lead narrowed (29.4 vs 72.5 lakh at 12:23, 39.8 vs 64.7 lakh at 13:00).
- Surplus is logged only while a strategy is looking for a first leg.

Open points before building:
- Candle length / how far back "previous" is.
- Minimum change that counts, to ignore noise.
- What happens when PCR change and surplus change disagree.
- Replay past days first (`scripts/claude/doubled-day-replay.js`).

### Data from 2026-12-14 (orchestrator log)

PCR readings (ANT option chain, spot +/- 300; OI in lakh). Gap 10:16-12:11: no strategy was looking for an entry.

| Time | Nifty spot | CE OI | PE OI | PCR | Change from previous |
|---|---|---|---|---|---|
| 10:00 | 25904 | 1061 | 856 | 0.81 | - |
| 10:05 | 25907 | 1005 | 950 | 0.95 | +0.14 |
| 10:10 | 25919 | 1083 | 865 | 0.80 | -0.15 |
| 10:15 | 25928 | 1111 | 888 | 0.80 | 0.00 |
| 12:11 | 25813 | 1093 | 933 | 0.85 | (gap) |
| 12:17 | 25810 | 1147 | 889 | 0.78 | -0.08 |
| 12:22 | 25819 | 1182 | 892 | 0.75 | -0.02 |
| 12:27 | 25830 | 1220 | 885 | 0.73 | -0.03 |
| 12:32 | 25859 | 1231 | 877 | 0.71 | -0.01 |
| 12:35 | 25850 | 1338 | 771 | 0.58 | -0.14 |
| 12:40 | 25894 | 1331 | 810 | 0.61 | +0.03 |
| 12:45 | 25886 | 1251 | 814 | 0.65 | +0.04 |
| 12:48 | 25876 | 1240 | 856 | 0.69 | +0.04 |
| 12:53 | 25874 | 1232 | 892 | 0.72 | +0.03 |
| 12:58 | 25855 | 1242 | 921 | 0.74 | +0.02 |
| 13:04 | 25862 | 1247 | 929 | 0.74 | 0.00 |

Order-book surplus samples (lakh):

| Time | CE | PE | CE minus PE |
|---|---|---|---|
| 10:00 | 42.9 | 53.4 | -10.5 |
| 10:10 | 44.8 | 51.0 | -6.2 |
| 12:11 | 26.2 | 73.8 | -47.6 |
| 12:20 | 29.1 | 75.0 | -45.9 |
| 12:30 | 33.2 | 67.4 | -34.2 |
| 12:40 | 51.5 | 60.1 | -8.6 |
| 12:50 | 43.4 | 61.3 | -17.9 |
| 13:00 | 40.8 | 63.3 | -22.5 |

What the levels and the changes said:
- PCR level said CE (below 1) in every reading, including while Nifty spot went from 25928 (10:15) to 25813 (12:11). CE legs bought around 10:11 (25900 CE at about 127) hit completeStop (entry - 60) at 12:10-12:11.
- PCR change does not give one direction: it flipped sign several times within minutes (10:05, 10:10). Sizes seen: 0.00 to 0.15 per 5 minutes.
- PCR rose from 0.58 (12:35) to 0.74 (12:58) while spot drifted from 25894 (12:40) to 25855.
- Surplus level said PE almost throughout; its CE-minus-PE gap narrowed from -47.6 (12:11) to -8.6 (12:40), then widened again.
- One day only: not enough to choose a rule. Replay more days before changing anything.
- The morning's losing CE first legs (ANT and Prism 390, kite and Breeze 65, `25900 CE`) were bought around 10:11, when the surplus led on CE only momentarily (10:11:39). A rule that needs the surplus lead to hold for a while, or to change by a minimum amount, would have been stricter there.

## 2026-12-14: wait for a pullback before re-buying a hedge

Question: the strategy re-buys a hedge at once after each target sale. Should it wait for a pullback (or some other condition) first?

What was seen (kite, DoubledSimpleContinuous, chain on `25800 PE` bought 98.85 at 12:17:04):
- CE hedges bought one after another from 12:25 to 12:40; 9 sold at target (+10,140 gross).
- The last one, 65 `25900 CE`, was bought at 105.35 at 12:40:18, straight after the previous CE sold at 105.15. It reached 107.80 four seconds later (target 109.35), then fell to 78.65 by 13:55. Nifty went 25897 -> 25864.
- The PE itself was bought just after the old CE stopped out; its high afterwards was 100.50, and 59.75 at 13:55. Nifty went 25807 -> 25864.
- While one PE is open no new PE hedge is bought for the falling CE (onePositionPerSide), so both legs then just wait.

Same day, SimpleContinuous kite: `25900 CE` hedge bought at 91.75 at 13:46:04, the highest CE tick of the following 8 minutes.

To weigh:
- A pullback condition (e.g. buy only after the price drops N points from the last sale, or after a pause) would avoid some top buys, but also miss rounds that went on: in the chain above most re-buys did reach target.
- Expiry was the next day, so time decay worked against every bought leg; not separated from direction here.
- Replay several days, counting both the rounds avoided and the rounds missed, before changing anything.

## 2026-12-14: halving rule (DoubledSimpleContinuous hedge step-down)

Idea: halve only until the hedge reaches double the original leg, and require losses covered + maxProfit / 2 (not just losses covered).

Rule before 2026-12-14's floor change (threshold still current): halve once, per newly sold hedge, when (profit from the sold hedges - open leg's loss) >= max(`hedgeReduceMinSurplus` 2000, `hedgeReduceSurplusRatio` 0.25 x loss); floor was `initialQuantity` (65). "Earned" = realized profit of the hedges already sold against the open leg; "open loss" = that leg's current loss.

Settled: "original leg" means the open leg being protected (a 130 PE gives a floor of 260).

Not decided, no change made:
- Threshold loss + maxProfit / 2. Which maxProfit: the Doubled block has 1000000 (half 500000, would never halve), `settings.maxProfit` is 5000 (half 2500), SimpleContinuous uses 10000 (half 5000). Suggested: a surplus of 5000 as its own setting.
- With an open leg of 130 the floor (260) is above the step 1 size (130): decide what a step smaller than the floor buys.

**Built and live since 14:03 on 2026-12-14 (uncommitted at the time of writing):** the floor only. A halved hedge is never below 2 x the open leg still being protected, and never above its step size. Confirm it in the header comment of `src/strategy/DoubledSimpleContinuousStrategy.ts`.

Every halving on 2026-12-14 up to 14:00 (earned - open loss >= 2000):

| Time | Broker | Open leg | Earned | Open loss | Surplus | Size |
|---|---|---|---|---|---|---|
| 12:04:53 | kite | 25900 CE (L3) | 5460 | 3351 | 2109 | 130 -> 65 |
| 12:05:53 | Breeze | 25900 CE (L3) | 5564 | 3348 | 2217 | 130 -> 65 |
| 12:37:37 | kite | 25800 PE (L13) | 7800 | 4303 | 3497 | 520 -> 260 |
| 12:38:07 | kite | 25800 PE (L13) | 8840 | 4453 | 4388 | 260 -> 130 |
| 12:39:07 | kite | 25800 PE (L13) | 9360 | 4777 | 4583 | 130 -> 65 |

Observations:
- The five surpluses were 2109 to 4583: a threshold of loss + 5000 would have blocked every one of them.
- With the floor alone: the two CE halvings (open leg 65, floor 130, step size 130) would not happen. The PE chain (open leg 130, floor 260) would stop at 260.

What-if for the L13 chain with floor 260, assuming the same prices and fills (not a replay):

| Hedge | Actual size, gross | Floor 260 |
|---|---|---|
| L18 (+4) | 260, +1040 | 260, +1040 |
| L19 (+4) | 130, +520 | 260, +1040 |
| L20-L22 (+4 each) | 65, +780 | 260, +3120 |
| L23 open, bought 105.35, at 78.65 (13:55) | 65, -1736 | 260, -6942 |

Total for these six: actual +604, floor 260 -1742. The bigger size earns more on winning rounds and loses more on the one left open.
