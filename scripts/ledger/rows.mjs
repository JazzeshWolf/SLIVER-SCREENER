// Ledger rows for the page, derived from dataset.json (scripts/ledger-build.mjs).
//
// One row per strike ever listed on the Sell tab: the first time it was listed
// at or above each CONV bar (an "entry"), the features at that moment, and the
// first time after the sale that each exit would have fired, so the page can
// simulate any combination of take-profit, stop and time stop without the
// full price path:
//   tp50 / tp75  premium decayed to 50% / 25% of the sale price
//   s15 / s2 / s3  premium risen to 1.5× / 2× / 3× the sale price
//   t3 / t5 / t7  first mark with 3 / 5 / 7 days or fewer to expiry
// Each is [time, price] or null. The exit is whichever enabled one fires first;
// otherwise the trade is held to expiry (or marked, if still open).
import { gateOf, istDay } from "./sim.mjs";

export const BARS = [0, 50, 55, 60, 65, 70, 75, 80];
const DAY = 86400e3;
const IST = 5.5 * 3600e3;
const dteAt = (t, exp) => Math.round((Date.parse(`${exp}T00:00:00Z`) - Date.parse(`${istDay(t)}T00:00:00Z`)) / DAY);
const intrinsic = (type, strike, fut) => (fut == null ? 0 : Math.max(0, type === "CE" ? fut - strike : strike - fut));
const r = (x, d = 2) => (Number.isFinite(x) ? +x.toFixed(d) : null);

/** Every listing of every strike, in time order, with its features. */
function listings(M, cols) {
  const out = [];
  for (const s of M.snaps) {
    const hour = +new Date(s.t + IST).toISOString().slice(11, 13);
    for (const c of s.c) {
      const ex = s.ex[c[cols.EX]];
      const type = c[cols.CE] ? "CE" : "PE";
      const strike = c[cols.STRIKE];
      const margin = c[cols.MARGIN];
      const rom = margin > 0 ? (c[cols.CREDIT] / margin) * 100 : null;
      out.push({
        key: `${ex.exp}|${strike}|${type}`, t: s.t, exp: ex.exp, strike, type,
        e: {
          at: s.t, conv: c[cols.CONV], dte: ex.dte, prem: c[cols.PREM], credit: c[cols.CREDIT], margin,
          pop: c[cols.POP], fut: ex.fut, slot: ex.slot, gate: gateOf(ex), vrp: ex.vrpVal,
          cush: ex.fut ? r(((type === "CE" ? strike - ex.fut : ex.fut - strike) / ex.fut) * 100, 1) : null,
          sigma: c[cols.SIGMA], rom: r(rom), yr: rom != null && ex.dte > 0 ? Math.round((rom * 365) / ex.dte) : null,
          iv: c[cols.IV], tab: c[cols.TAB], score: s.score, regime: s.regime, hour,
        },
      });
    }
  }
  return out;
}

/** Exit marks for a sale of `key` at (t0, prem). */
export function exitMarks(path, t0, prem, exp) {
  const x = { tp50: null, tp75: null, s15: null, s2: null, s3: null, t3: null, t5: null, t7: null };
  let worst = prem;
  if (path) for (const [t, p] of path) {
    if (t <= t0) continue;
    if (p > worst) worst = p;
    if (!x.tp50 && p <= prem * 0.5) x.tp50 = [t, p];
    if (!x.tp75 && p <= prem * 0.25) x.tp75 = [t, p];
    if (!x.s15 && p >= prem * 1.5) x.s15 = [t, p];
    if (!x.s2 && p >= prem * 2) x.s2 = [t, p];
    if (!x.s3 && p >= prem * 3) x.s3 = [t, p];
    const d = dteAt(t, exp);
    if (!x.t7 && d <= 7) x.t7 = [t, p];
    if (!x.t5 && d <= 5) x.t5 = [t, p];
    if (!x.t3 && d <= 3) x.t3 = [t, p];
  }
  return { x, worst };
}

export function nowOf(M, row, asOfT, latestT) {
  const asOfDay = istDay(asOfT);
  const path = M.series[row.k];
  if (row.expiry < asOfDay) {
    const fut = M.settle[row.expiry] ?? M.lastFut[row.expiry] ?? null;
    return { state: "expired", price: fut == null ? null : intrinsic(row.type, row.strike, fut), fut };
  }
  const last = path?.at(-1) ?? [row.t, null];
  const fut = M.lastFut[row.expiry] ?? null;
  return { state: "open", price: Math.max(last[1] ?? 0, intrinsic(row.type, row.strike, fut)), fut, at: last[0], quoted: last[0] >= latestT };
}

/** Rows for "everything the Sell tab listed". */
export function ledgerRows(ds) {
  const rows = [];
  for (const [id, M] of Object.entries(ds.metals)) {
    const latestT = M.snaps.at(-1)?.t ?? 0;
    const byKey = new Map();
    for (const L of listings(M, ds.meta.cols)) {
      let row = byKey.get(L.key);
      if (!row) {
        row = { k: L.key, metal: id, symbol: M.symbol, expiry: L.exp, strike: L.strike, type: L.type, lotUnits: M.lotUnits, peakConv: L.e.conv, entries: {}, t: L.t };
        byKey.set(L.key, row);
      }
      row.peakConv = Math.max(row.peakConv, L.e.conv);
      for (const bar of BARS) if (!row.entries[bar] && L.e.conv >= bar) row.entries[bar] = { ...L.e };
    }
    for (const row of byKey.values()) {
      for (const e of Object.values(row.entries)) Object.assign(e, exitMarks(M.series[row.k], e.at, e.prem, row.expiry));
      row.now = nowOf(M, row, ds.meta.lastT, latestT);
      delete row.t;
      rows.push(row);
    }
  }
  return rows;
}

/** Rows for "Telegram alerts (current rules)": the first alert per strike. */
export function alertRows(ds, alerts) {
  const out = [], seen = new Map();
  const listed = {};
  for (const [id, M] of Object.entries(ds.metals)) listed[id] = listings(M, ds.meta.cols);
  for (const a of alerts) {
    const k = `${a.metal}|${a.expiry}|${a.strike}|${a.type}`;
    if (seen.has(k)) { seen.get(k).alerts++; continue; }
    const M = ds.metals[a.metal];
    const key = `${a.expiry}|${a.strike}|${a.type}`;
    // The listing the alert was raised on: the last one at or before the run.
    let L = null;
    for (const x of listed[a.metal]) { if (x.t > a.t) break; if (x.key === key) L = x; }
    if (!L) continue;
    const e = { ...L.e, conv: a.conv, prem: a.prem };
    Object.assign(e, exitMarks(M.series[key], e.at, e.prem, a.expiry));
    const row = { k: key, metal: a.metal, symbol: M.symbol, expiry: a.expiry, strike: a.strike, type: a.type, lotUnits: M.lotUnits, peakConv: a.conv, alerts: 1, e };
    row.now = nowOf(M, row, ds.meta.lastT, M.snaps.at(-1)?.t ?? 0);
    seen.set(k, row);
    out.push(row);
  }
  return out;
}
