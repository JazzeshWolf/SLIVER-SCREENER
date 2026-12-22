# Xerxes audit: method, written before any result was looked at (22 Dec 2026)

Data
- A: the private end-of-day archive, 11 Aug to 21 Dec 2026, re-read from raw JSON (not via the
  earlier session's database, build.mjs or engine.mjs).
- B: the NSE's own daily F&O price files (bhavcopy), Jan 2019 to Dec 2026: open/high/low/close,
  volume, open interest for every NSE contract, plus cash-market and index files for the underlying.
  Nobody tuned these rules on anything before Aug 2026, so B up to 31 Jul 2026 is truly unseen.
  SENSEX options are on BSE and are not in B.

Primary test (one combination, no search)
- Replay the two "Recommended" gates exactly as given, through the live scorer (analytics.mjs,
  imported, not re-implemented), on every trading day of B. First check the replay against A.
- One entry per contract on the first close it passes; then a second count of best strike per
  underlying + expiry (what the bot does).
- Entry at that day's close less slippage; exit: 50% limit order filled if a later day's LOW
  reaches it, else settlement at the underlying's close on expiry day.
- Costs: brokerage Rs 20 per order, STT, exchange, stamp, GST at current rates; half the measured
  bid-ask spread each way.
- Return is on realistic margin, not 15% / 8%.
- Independent bets: average by expiry cycle and side first; ranges from resampling whole cycles.

Baseline: every traded out-of-the-money strike the screen could have shown on the same day, side,
days-to-expiry band and distance band, ignoring conviction and ROM.

Parts test: drop or move one gate at a time (conviction, cushion, ROM, days, results, side).

Exits: 50% / hold / stop at 2x and 3x credit (daily HIGH; gap opens fill at the open) / spread.

Search discipline: any rule change proposed from B is chosen on 2019-2022 only and looked at once
on Jan 2023 to Jul 2026. Number of combinations tried is reported. No search beyond a coarse grid.

What B cannot test: results-date filter (no historical calendar), real SPAN margins, true fills.

## Addendum, written after the primary test and before the search
Primary test showed: only stock calls had a positive range on unseen years; the premium kept (about half)
was the same with or without conviction. One search only, stock calls only:
- entry next morning at the open; one trade per name and expiry, first day the gate is met; at least 50 lots traded
- cushion {1.2, 1.5, 1.75, 2.0} x ROM {2, 3} x conviction {none, 65} x days {5-14, 5-20} = 32 entry rules
- exits {50%; 50% + stop at 3x; hold + stop at 3x} = 96 combinations
- chosen on 2019-2022 by the lower end of the 90% range (whole cycles resampled), among combinations whose
  neighbours also have a positive lower end; then read once on Jan 2023 - Jul 2026.
Spreads and index trades are described, not searched.
