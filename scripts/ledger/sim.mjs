// Shared simulator for the Sell Backtest Ledger research (plain JS, no deps).
//
// A "candidate" is one strike as the Sell tab listed it on one fresh snapshot,
// with the features it had at that moment. A "rule" filters candidates and
// fixes an exit. Two ways to trade a rule:
//
//   simulate()   ONE POSITION AT A TIME in one commodity, the way the owner
//                trades: while flat, sell the qualifying strike with the best
//                promised return per year; hold it until it exits; only then
//                look again. A strike already traded is not sold twice on the
//                same expiry. Returns are % of the broker margin PER LOT, so
//                they scale linearly with the number of lots.
//   everyTrade() every strike the first time it qualifies, one lot each: how
//                much the rule depends on which trade happened to come first.
//
// Exits: take profit when the premium has decayed to `tp` of the sale price
// (0.5 = buy back at half), a stop when it has risen to `stop` × the sale price,
// a time stop at `timeStop` days to expiry, else held to expiry (settled at
// intrinsic value against the last future captured on or before expiry day).
// A take-profit does not cap a loss: a trade that never decays is held. No
// brokerage, taxes or slippage.

const IST = 5.5 * 3600e3;
const DAY = 86400e3;
export const istDay = (t) => new Date(t + IST).toISOString().slice(0, 10);
export const istMonth = (t) => new Date(t + IST).toISOString().slice(0, 7);
export const MONTH_MS = 30.44 * DAY;
/** MCX options expire at the close; 23:30 IST is close enough for ordering. */
export const expiryT = (exp) => Date.parse(`${exp}T18:00:00Z`);
const dteAt = (t, exp) => Math.round((Date.parse(`${exp}T00:00:00Z`) - Date.parse(`${istDay(t)}T00:00:00Z`)) / DAY);

export const gateOf = (ex) => (ex.vrp && ex.veto ? "both" : ex.vrp ? "vrp" : ex.veto ? "veto" : "none");

/**
 * Unpack one commodity of dataset.json into candidates and price paths.
 * `asOfT` is the last snapshot time across commodities (marks are as of then).
 */
export function prepare(M, asOfT, cols) {
  const k = cols;
  const paths = {};
  for (const [key, s] of Object.entries(M.series)) {
    const t = new Float64Array(s.length), p = new Float64Array(s.length);
    s.forEach(([a, b], i) => { t[i] = a; p[i] = b; });
    paths[key] = { t, p };
  }
  const asOfDay = istDay(asOfT);
  let gi = 0;
  const snaps = M.snaps.map((s) => {
    const hour = +new Date(s.t + IST).toISOString().slice(11, 13);
    const cands = s.c.map((r) => {
      const ex = s.ex[r[k.EX]];
      const type = r[k.CE] ? "CE" : "PE";
      const strike = r[k.STRIKE];
      const cushPct = ex.fut ? (type === "CE" ? strike - ex.fut : ex.fut - strike) / ex.fut * 100 : null;
      const rom = r[k.MARGIN] > 0 ? (r[k.CREDIT] / r[k.MARGIN]) * 100 : 0;
      return {
        i: gi++, key: `${ex.exp}|${strike}|${type}`, exp: ex.exp, slot: ex.slot, dte: ex.dte, fut: ex.fut,
        strike, type, conv: r[k.CONV], prem: r[k.PREM], credit: r[k.CREDIT], margin: r[k.MARGIN],
        pop: r[k.POP], sigma: r[k.SIGMA], iv: r[k.IV], tab: r[k.TAB], touch: r[k.TOUCH],
        cushPct, rom, yr: ex.dte > 0 ? (rom * 365) / ex.dte : 0,
        gate: gateOf(ex), vrpVal: ex.vrpVal, score: s.score, regime: s.regime, hour,
        // Sold against the direction read: a put while the score is bearish, a call while bullish.
        against: (type === "PE" && s.score <= -1) || (type === "CE" && s.score >= 1),
        t: s.t,
      };
    });
    return { t: s.t, month: istMonth(s.t), score: s.score, cands };
  });
  const finished = (exp) => exp < asOfDay;
  return { snaps, paths, settle: M.settle, lastFut: M.lastFut, lotUnits: M.lotUnits, asOfT, finished };
}

/** Where a sale at (t0, prem) exits under `exit`. Memoised per candidate. */
export function exitOf(P, c, exit, memo) {
  const mk = memo ? `${c.i}|${exit.tp ?? 0}|${exit.stop ?? 0}|${exit.timeStop ?? 0}` : null;
  if (mk && memo.has(mk)) return memo.get(mk);
  const path = P.paths[c.key];
  const tpPx = exit.tp ? c.prem * exit.tp : -Infinity;
  const stopPx = exit.stop ? c.prem * exit.stop : Infinity;
  let worst = c.prem, out = null;
  if (path) {
    // First mark strictly after the sale.
    let lo = 0, hi = path.t.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (path.t[m] <= c.t) lo = m + 1; else hi = m; }
    for (let j = lo; j < path.t.length; j++) {
      const t = path.t[j], p = path.p[j];
      if (t > expiryT(c.exp)) break;
      if (p > worst) worst = p;
      if (p <= tpPx) { out = { t, px: p, how: "tp" }; break; }
      if (p >= stopPx) { out = { t, px: p, how: "stop" }; break; }
      if (exit.timeStop != null && dteAt(t, c.exp) <= exit.timeStop) { out = { t, px: p, how: "time" }; break; }
    }
  }
  if (!out) {
    const intr = (f) => (f == null ? 0 : Math.max(0, c.type === "CE" ? f - c.strike : c.strike - f));
    if (P.finished(c.exp)) {
      const f = P.settle[c.exp] ?? P.lastFut[c.exp];
      out = { t: expiryT(c.exp), px: intr(f), how: "expiry" };
    } else {
      const last = path ? path.p[path.p.length - 1] : c.prem;
      out = { t: Infinity, px: Math.max(last, intr(P.lastFut[c.exp])), how: "open" };
    }
  }
  const lot = P.lotUnits;
  const res = {
    ...out,
    pnl: (c.prem - out.px) * lot, // ₹ per lot
    ret: ((c.prem - out.px) * lot / c.margin) * 100, // % of margin per lot
    dip: ((c.prem - worst) * lot / c.margin) * 100, // worst mark, % of margin (≤ 0)
    days: out.t === Infinity ? (P.asOfT - c.t) / DAY : (out.t - c.t) / DAY,
  };
  if (mk) memo.set(mk, res);
  return res;
}

/** Does candidate `c` pass `rule`'s entry filters? */
export function passes(rule, c) {
  if (c.conv < (rule.convMin ?? 0) || c.conv > (rule.convMax ?? 100)) return false;
  if (c.dte < (rule.dteMin ?? 0) || c.dte > (rule.dteMax ?? 999)) return false;
  if (rule.cushMin != null && !(c.cushPct >= rule.cushMin)) return false;
  if (rule.cushMax != null && !(c.cushPct <= rule.cushMax)) return false;
  if (rule.romMin != null && !(c.rom >= rule.romMin)) return false;
  if (rule.popMin != null && !(c.pop >= rule.popMin)) return false;
  if (rule.slots != null && !(c.slot < rule.slots)) return false;
  const g = rule.gate ?? "any";
  if (g === "open" && c.gate !== "none") return false;
  if (g === "blocked" && c.gate === "none") return false;
  if (g === "noveto" && (c.gate === "veto" || c.gate === "both")) return false;
  if (g === "novrp" && (c.gate === "vrp" || c.gate === "both")) return false;
  const s = rule.side ?? "both";
  if (s === "PE" || s === "CE") return c.type === s;
  if (s === "trend") return c.score <= -1 ? c.type === "CE" : c.score >= 1 ? c.type === "PE" : true;
  return true;
}

/** Which qualifying strike to sell: best promised return per year (default) or highest CONV. */
export const better = (a, b, pick = "yr") => b == null || (pick === "conv"
  ? a.conv > b.conv || (a.conv === b.conv && a.yr > b.yr)
  : a.yr > b.yr || (a.yr === b.yr && a.conv > b.conv));

/** One position at a time. `opts.exclude`: expiries whose strikes may not be sold. */
export function simulate(P, rule, opts = {}) {
  const { exclude = null, memo = null, from = -Infinity, pick: pickBy = "yr" } = opts;
  const exit = rule.exit ?? { tp: 0.5 };
  const sold = new Set();
  const trades = [];
  let busyUntil = -Infinity;
  for (const s of P.snaps) {
    if (s.t < from || s.t < busyUntil) continue;
    let pick = null;
    for (const c of s.cands) {
      if (exclude && exclude.has(c.exp)) continue;
      if (sold.has(c.key) || !passes(rule, c) || !(c.margin > 0) || !(c.prem > 0)) continue;
      if (better(c, pick, pickBy)) pick = c;
    }
    if (!pick) continue;
    const x = exitOf(P, pick, exit, memo);
    sold.add(pick.key);
    trades.push({ c: pick, x });
    busyUntil = x.t === Infinity ? Infinity : x.t + 1;
    if (busyUntil === Infinity) break;
  }
  return trades;
}

/** Every strike the first time it qualifies, one lot each. */
export function everyTrade(P, rule, opts = {}) {
  const { exclude = null, memo = null } = opts;
  const exit = rule.exit ?? { tp: 0.5 };
  const seen = new Set(), trades = [];
  for (const s of P.snaps) for (const c of s.cands) {
    if (exclude && exclude.has(c.exp)) continue;
    if (seen.has(c.key) || !passes(rule, c) || !(c.margin > 0) || !(c.prem > 0)) continue;
    seen.add(c.key);
    trades.push({ c, x: exitOf(P, c, exit, memo) });
  }
  return trades;
}

/** Summary of a list of trades over a period of `months` months. */
export function stats(trades, months, P) {
  const byMonth = {};
  let sum = 0, wins = 0, worst = 0, dip = 0, closed = 0, pnl = 0;
  const exps = new Set();
  for (const { c, x } of trades) {
    const m = istMonth(x.t === Infinity ? P.asOfT : x.t);
    byMonth[m] = (byMonth[m] ?? 0) + x.ret;
    sum += x.ret; pnl += x.pnl;
    if (x.ret > 0) wins++;
    if (x.how !== "open") closed++;
    worst = Math.min(worst, x.ret);
    dip = Math.min(dip, x.dip);
    exps.add(c.exp);
  }
  const mv = Object.values(byMonth);
  return {
    n: trades.length, closed, expiries: exps.size, wins, winRate: trades.length ? wins / trades.length : 0,
    total: sum, pnlPerLot: pnl, perMonth: months > 0 ? sum / months : 0,
    avg: trades.length ? sum / trades.length : 0,
    worstTrade: worst, worstDip: dip, worstMonth: mv.length ? Math.min(...mv) : 0, byMonth,
  };
}

/** Peak-to-trough drawdown of the cumulative return, % of margin per lot. */
export function drawdown(trades) {
  let eq = 0, peak = 0, dd = 0;
  for (const { x } of [...trades].sort((a, b) => a.x.t - b.x.t)) {
    eq += x.ret; peak = Math.max(peak, eq); dd = Math.min(dd, eq - peak);
  }
  return dd;
}
