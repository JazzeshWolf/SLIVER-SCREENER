// Sell Backtest Ledger — step 2 of 3: find each commodity's recommended rule.
//
//   node scripts/ledger-research.mjs [--out .ledger] [--md research/presets-<date>.md]
//
// Reads .ledger/dataset.json (scripts/ledger-build.mjs) and writes
// .ledger/research.json (for the page) plus a Markdown write-up with the tables.
//
// Method, per commodity, exit fixed at the owner's default (take profit at 50%):
//  1. One factor at a time: every strike the first time each IST day it is
//     listed, bucketed by CONV, DTE, cushion, ROM, gate, side, … .
//  2. A coarse grid of at most five free settings, grouped into nested families
//     (CONV → +DTE → +cushion → +gate → +side). Each family is scored out of
//     sample by leave-one-expiry-out (fit on every other expiry, trade the one
//     left out) and checked by walk-forward by month. The family with the best
//     out-of-sample return per month wins; among families within one standard
//     error of it, the simplest. Its fit on all the data is the recommendation.
//  3. A rule needs 20+ trades on 3+ expiries. Strikes on one expiry win or lose
//     together, so confidence is graded on the number of expiries.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { dirname, join, resolve } from "node:path";
import {
  MONTH_MS, drawdown, everyTrade, exitOf, istDay, istMonth, passes, prepare, simulate, stats,
} from "./ledger/sim.mjs";
import { exitMarks, nowOf } from "./ledger/rows.mjs";

const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT = resolve(arg("out", ".ledger"));
const ds = JSON.parse(readFileSync(join(OUT, "dataset.json"), "utf8"));
const asOfT = ds.meta.lastT;
const asOfDay = istDay(asOfT);
const MD = resolve(arg("md", `research/presets-${asOfDay}.md`));
const METALS = Object.keys(ds.metals);
const NAMES = { silver: "Silver (SILVERM)", gold: "Gold (GOLDM)", copper: "Copper (COPPER)", crude: "Crude (CRUDEOILM)" };
const TP50 = { tp: 0.5 };
const MIN_TRADES = 20, MIN_EXP = 3;
// Every exit the page offers: take profit (none / 50% / 75%) × stop (none /
// 1.5× / 2× / 3×) × time stop (none / 7 / 5 / 3 days left). One position at a
// time is path-dependent, so the page gets the exact sequence for each.
const EXIT_KEYS = [];
for (const tp of [0, 50, 75]) for (const stop of [0, 1.5, 2, 3]) for (const time of [0, 7, 5, 3]) EXIT_KEYS.push({ key: `${tp}|${stop}|${time}`, exit: { tp: tp ? 1 - tp / 100 : null, stop: stop || null, timeStop: time || null } });

// ---------------------------------------------------------------------------
// Grid and families
// ---------------------------------------------------------------------------
const AXES = {
  conv: [0, 50, 55, 60, 65, 70],
  dte: [[5, 999], [10, 999], [15, 999], [20, 999], [10, 30], [20, 45]],
  cush: [0, 4, 6, 8, 10, 12],
  gate: ["any", "open"],
  // Not "puts only" / "calls only": every metal and crude fell from August to
  // December, so a fixed side just encodes that direction (calls-only won
  // everywhere), and leaving an expiry out cannot catch it — every expiry
  // shares the trend. "With the trend" uses the direction score known at sale.
  side: ["both", "trend"],
};
const DEFAULT = { conv: 0, dte: [10, 999], cush: 0, gate: "any", side: "both" };
const FAMILIES = [
  { id: "F1", free: ["conv"], label: "CONV" },
  { id: "F2", free: ["conv", "dte"], label: "CONV + DTE" },
  { id: "F3", free: ["conv", "dte", "cush"], label: "CONV + DTE + cushion" },
  { id: "F4", free: ["conv", "dte", "cush", "gate"], label: "+ gate" },
  { id: "F5", free: ["conv", "dte", "cush", "gate", "side"], label: "+ side (both or with the trend)" },
];
const toRule = (o) => ({ convMin: o.conv, dteMin: o.dte[0], dteMax: o.dte[1], cushMin: o.cush || null, gate: o.gate, side: o.side, exit: TP50 });
const ruleId = (o) => `c${o.conv}|d${o.dte.join("-")}|k${o.cush}|g${o.gate}|s${o.side}`;
const allConfigs = [];
for (const conv of AXES.conv) for (const dte of AXES.dte) for (const cush of AXES.cush) for (const gate of AXES.gate) for (const side of AXES.side) {
  allConfigs.push({ conv, dte, cush, gate, side });
}
const inFamily = (o, fam) => Object.keys(DEFAULT).every((ax) => fam.free.includes(ax) || JSON.stringify(o[ax]) === JSON.stringify(DEFAULT[ax]));

export function describe(o, exit = TP50) {
  const bits = [];
  bits.push(o.conv ? `CONV ${o.conv}+` : "any CONV");
  bits.push(o.dte[1] < 999 ? `${o.dte[0]}–${o.dte[1]} days to expiry` : `${o.dte[0]}+ days to expiry`);
  if (o.cush) bits.push(`${o.cush}%+ out of the money`);
  if (o.gate === "open") bits.push("only while the gates are open");
  bits.push(o.side === "both" ? "puts or calls" : o.side === "PE" ? "puts only" : o.side === "CE" ? "calls only" : "the side the direction score favours");
  const ex = [exit.tp ? `take profit at ${Math.round((1 - exit.tp) * 100)}%` : "hold to expiry"];
  if (exit.stop) ex.push(`stop at ${exit.stop}× the premium`);
  if (exit.timeStop != null) ex.push(`out at ${exit.timeStop} days left`);
  return `${bits.join(", ")}; ${ex.join(", ")}`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const sd = (a) => { if (a.length < 2) return 0; const m = mean(a); return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1)); };
const f1 = (x) => (x == null || !Number.isFinite(x) ? "–" : x.toFixed(1));
const f2 = (x) => (x == null || !Number.isFinite(x) ? "–" : x.toFixed(2));
const pct = (x) => `${Math.round(x * 100)}%`;

function bucketTable(units, key, buckets) {
  return buckets.map(([label, test]) => {
    const u = units.filter((x) => test(key(x.c)));
    const exps = new Set(u.map((x) => x.c.exp));
    const days = u.reduce((s, x) => s + Math.max(0.5, x.tp.days), 0);
    const ret = u.reduce((s, x) => s + x.tp.ret, 0);
    return {
      label, n: u.length, expiries: exps.size,
      winRate: u.length ? u.filter((x) => x.tp.ret > 0).length / u.length : null,
      avg: u.length ? ret / u.length : null,
      avgHold: u.length ? mean(u.map((x) => x.hold.ret)) : null,
      yrMade: days > 0 ? (ret / days) * 365 : null,
      yrPromised: u.length ? mean(u.map((x) => x.c.yr)) : null,
      worst: u.length ? Math.min(...u.map((x) => x.tp.ret)) : null,
      dip: u.length ? Math.min(...u.map((x) => x.tp.dip)) : null,
    };
  });
}
const R = (lo, hi) => (v) => v != null && v >= lo && v < hi;
const FACTORS = [
  ["CONV at sale", (c) => c.conv, [["<40", R(-1, 40)], ["40–49", R(40, 50)], ["50–54", R(50, 55)], ["55–59", R(55, 60)], ["60–64", R(60, 65)], ["65–69", R(65, 70)], ["70–74", R(70, 75)], ["75+", R(75, 101)]]],
  ["Days to expiry", (c) => c.dte, [["1–4", R(1, 5)], ["5–9", R(5, 10)], ["10–14", R(10, 15)], ["15–19", R(15, 20)], ["20–29", R(20, 30)], ["30–44", R(30, 45)], ["45+", R(45, 999)]]],
  ["Cushion, % out of the money", (c) => c.cushPct, [["<3%", R(-99, 3)], ["3–5%", R(3, 5)], ["5–7%", R(5, 7)], ["7–9%", R(7, 9)], ["9–12%", R(9, 12)], ["12–15%", R(12, 15)], ["15%+", R(15, 999)]]],
  ["Cushion, σ", (c) => c.sigma, [["<1σ", R(-9, 1)], ["1–1.25σ", R(1, 1.25)], ["1.25–1.5σ", R(1.25, 1.5)], ["1.5–2σ", R(1.5, 2)], ["2σ+", R(2, 99)]]],
  ["ROM at sale (credit ÷ margin)", (c) => c.rom, [["<1%", R(-9, 1)], ["1–1.5%", R(1, 1.5)], ["1.5–2%", R(1.5, 2)], ["2–3%", R(2, 3)], ["3–4%", R(3, 4)], ["4%+", R(4, 999)]]],
  ["POP at sale", (c) => c.pop, [["<85%", R(0, 0.85)], ["85–90%", R(0.85, 0.9)], ["90–95%", R(0.9, 0.95)], ["95%+", R(0.95, 1.01)]]],
  ["Gate when sold", (c) => c.gate, [["open", (g) => g === "none"], ["VRP negative", (g) => g === "vrp"], ["event veto", (g) => g === "veto"], ["both", (g) => g === "both"]]],
  ["Side", (c) => c.type, [["puts", (s) => s === "PE"], ["calls", (s) => s === "CE"]]],
  ["Against the direction read", (c) => (Math.abs(c.score) < 1 ? "none" : c.against ? "against" : "with"), [["with the read", (v) => v === "with"], ["no lean", (v) => v === "none"], ["against the read", (v) => v === "against"]]],
  ["Expiry slot", (c) => c.slot, [["current", (s) => s === 0], ["next", (s) => s === 1], ["far", (s) => s >= 2]]],
  ["Rank on the tab", (c) => c.tab, [["1–2", R(0, 2)], ["3–4", R(2, 4)], ["5–8", R(4, 8)]]],
  ["Time of day (IST)", (c) => c.hour, [["09–12", R(9, 12)], ["12–15", R(12, 15)], ["15–18", R(15, 18)], ["18–21", R(18, 21)], ["21–24", R(21, 24)]]],
];

// ---------------------------------------------------------------------------
// Per commodity
// ---------------------------------------------------------------------------
const results = {};
const preps = {};

/** Everything for one commodity: factor tables, search, recommendation. */
function researchMetal(id) {
  const t0 = Date.now();
  const M = ds.metals[id];
  if (!M.snaps.length) return null;
  const P = prepare(M, asOfT, ds.meta.cols);
  const months = (asOfT - M.snaps[0].t) / MONTH_MS;
  const memo = new Map();

  // 1. Factor tables: each strike's first listing each IST day, take profit at 50% (and held, for contrast).
  const units = [];
  const seenDay = new Set();
  for (const s of P.snaps) for (const c of s.cands) {
    const k = `${c.key}|${istDay(c.t)}`;
    if (seenDay.has(k)) continue;
    seenDay.add(k);
    units.push({ c, tp: exitOf(P, c, TP50, memo), hold: exitOf(P, c, {}, memo) });
  }
  const finishedUnits = units.filter((u) => u.tp.how !== "open");
  const factors = FACTORS.map(([name, key, buckets]) => ({ name, rows: bucketTable(finishedUnits, key, buckets) }));

  // 2. Search.
  //
  // One position at a time takes only 6–16 trades in four months, and which
  // ones depends on what happened to be open when a crash came: a path that
  // dodged November looks like 10% a month. So rules are scored on every entry
  // a one-position trader could have made — each strike's first qualifying
  // listing each IST day — and their one-position return is estimated as
  //   average return per trade ÷ average days held × 30.44 × share of days
  //   on which anything qualified
  // (the renewal rate of a trader who sells again as soon as the last trade
  // closes). The exact one-position sequences are still simulated and shown.
  const expiries = [...new Set(P.snaps.flatMap((s) => s.cands.map((c) => c.exp)))].sort();
  const tradingDays = new Set(P.snaps.map((s) => istDay(s.t))).size;
  const unitsFor = (rule, exit = TP50) => {
    const seen = new Set(), U = [];
    for (const s of P.snaps) for (const c of s.cands) {
      if (!passes(rule, c) || !(c.margin > 0) || !(c.prem > 0)) continue;
      const k = `${c.key}|${istDay(c.t)}`;
      if (seen.has(k)) continue;
      seen.add(k);
      U.push({ c, x: exitOf(P, c, exit, memo) });
    }
    return U;
  };
  const rate = (U) => {
    if (!U.length) return { n: 0, strikes: 0, exps: 0, avg: 0, days: 0, rate: -Infinity, worst: 0, win: 0, avail: 0 };
    const avg = mean(U.map((u) => u.x.ret)), days = mean(U.map((u) => Math.max(0.5, u.x.days)));
    const avail = new Set(U.map((u) => istDay(u.c.t))).size / tradingDays;
    return { n: U.length, strikes: new Set(U.map((u) => u.c.key)).size, exps: new Set(U.map((u) => u.c.exp)).size, avg, days, avail,
      rate: (avg / days) * 30.44 * avail, worst: Math.min(0, ...U.map((u) => u.x.ret)), win: U.filter((u) => u.x.ret > 0).length / U.length };
  };
  const okGuard = (r) => r.strikes >= MIN_TRADES && r.exps >= MIN_EXP;
  const better = (x, best) => !best || x.r.rate > best.r.rate + 1e-9 || (Math.abs(x.r.rate - best.r.rate) < 1e-9 && x.r.worst > best.r.worst);
  const pickBest = (cands) => { let best = null; for (const x of cands) if (okGuard(x.r) && better(x, best)) best = x; return best; };
  // The search, for one exit. Run for the owner's default (take profit at 50%)
  // and, to see whether a stop on top of it rescues a commodity, with stops.
  function search(exit) {
    const U = new Map(); // ruleId → units (this exit)
    const unitsOf = (o) => { const k = ruleId(o); if (!U.has(k)) U.set(k, unitsFor(toRule(o), exit)); return U.get(k); };
    const R0 = new Map();
    const rateOf = (o) => { const k = ruleId(o); if (!R0.has(k)) R0.set(k, rate(unitsOf(o))); return R0.get(k); };
    for (const o of allConfigs) rateOf(o);

    const famOut = [];
    const foldR = new Map();
    for (const fam of FAMILIES) {
      const members = allConfigs.filter((o) => inFamily(o, fam));
      // Leave one expiry out: fit on the other expiries' entries, trade the one left out.
      const perFold = [], picks = [], pool = [];
      for (const E of expiries) {
        const fits = members.map((o) => {
          const k = `${ruleId(o)}#${E}`;
          if (!foldR.has(k)) foldR.set(k, rate(unitsOf(o).filter((u) => u.c.exp !== E)));
          return { o, r: foldR.get(k) };
        });
        const best = pickBest(fits);
        const held = best ? unitsOf(best.o).filter((u) => u.c.exp === E) : [];
        if (!held.length) continue;
        pool.push(...held);
        const hr = rate(held);
        perFold.push({ exp: E, n: held.length, avg: hr.avg, days: hr.days, rate: (hr.avg / hr.days) * 30.44, worst: hr.worst, rule: ruleId(best.o), finished: P.finished(E) });
        picks.push(ruleId(best.o));
      }
      // Walk-forward by month: fit on entries that had closed before the month, trade the month.
      const wf = [], wfPool = [];
      for (const m of [...new Set(P.snaps.map((s) => s.month))].slice(1)) {
        const mStart = Date.parse(`${m}-01T00:00:00+05:30`);
        const fits = members.map((o) => ({ o, r: rate(unitsOf(o).filter((u) => u.x.t < mStart)) }));
        const best = pickBest(fits) ?? fits.filter((f) => f.r.n >= 5).sort((x, y) => y.r.rate - x.r.rate)[0];
        if (!best) continue;
        const inM = unitsOf(best.o).filter((u) => istMonth(u.c.t) === m);
        wfPool.push(...inM);
        const r = rate(inM);
        wf.push({ month: m, n: inM.length, avg: r.avg, rate: inM.length ? (r.avg / r.days) * 30.44 : 0, rule: ruleId(best.o) });
      }
      const oos = rate(pool), wfr = rate(wfPool);
      // Standard error over folds with enough entries to mean something: a
    // just-listed expiry with 3 entries would otherwise dominate it.
    const fr = perFold.filter((f) => f.n >= 20).map((f) => f.rate);
      const fitAll = pickBest(members.map((o) => ({ o, r: rateOf(o) })));
      const pickCount = picks.length ? Math.max(...Object.values(picks.reduce((acc, q) => ((acc[q] = (acc[q] ?? 0) + 1), acc), {}))) : 0;
      famOut.push({
        id: fam.id, label: fam.label, free: fam.free.length, members: members.length,
        oosPerMonth: oos.n ? oos.rate : 0, oosSE: fr.length > 1 ? sd(fr) / Math.sqrt(fr.length) : 0, oosAvg: oos.avg, oosN: oos.n,
        oosWorst: oos.worst, oosPositive: perFold.filter((f) => f.avg > 0).length, folds: perFold.length, perFold, wf,
        wfPerMonth: wfr.n ? wfr.rate : 0, stability: `${pickCount}/${picks.length}`, fit: fitAll ? fitAll.o : null,
      });
    }
    const valid = famOut.filter((f) => f.fit);
    const bestFam = valid.reduce((x, y) => (y.oosPerMonth > x.oosPerMonth ? y : x), valid[0]);
    const chosenFam = valid.filter((f) => f.oosPerMonth >= bestFam.oosPerMonth - bestFam.oosSE)
      .sort((x, y) => x.free - y.free || y.oosPerMonth - x.oosPerMonth)[0] ?? bestFam;
    return { famOut, chosenFam, rateOf, unitsOf };
  }
  const REGIMES = [
    { id: "tp50", label: "take profit 50%", exit: { tp: 0.5 } },
    { id: "tp50s15", label: "take profit 50% + stop 1.5×", exit: { tp: 0.5, stop: 1.5 } },
    { id: "tp50s2", label: "take profit 50% + stop 2×", exit: { tp: 0.5, stop: 2 } },
    { id: "tp50s3", label: "take profit 50% + stop 3×", exit: { tp: 0.5, stop: 3 } },
  ];
  const searches = REGIMES.map((g) => ({ ...g, ...search(g.exit) }));
  // Edge test for a search's chosen rule (same test as the verdict below).
  const edgeOf = (S) => {
    const f = S.chosenFam; if (!f?.fit) return false;
    const fins = f.perFold.filter((x) => x.finished);
    return f.oosPerMonth > 0.5 && fins.filter((x) => x.avg > 0).length >= Math.ceil(fins.length * 0.75) && S.rateOf(f.fit).avg > 0;
  };
  // The owner's default exit wins if it has an edge; otherwise the stop that
  // does best out of sample, if any has an edge; otherwise report the default.
  const primary = searches[0];
  // Among stops with an edge, those within one standard error of the best are
  // a tie, broken by the smaller worst trade out of sample.
  const withStops = searches.slice(1).filter(edgeOf).sort((x, y) => y.chosenFam.oosPerMonth - x.chosenFam.oosPerMonth);
  const top = withStops[0];
  const tied = top ? withStops.filter((x) => x.chosenFam.oosPerMonth >= top.chosenFam.oosPerMonth - top.chosenFam.oosSE).sort((x, y) => y.chosenFam.oosWorst - x.chosenFam.oosWorst) : [];
  const S = edgeOf(primary) ? primary : tied[0] ?? primary;
  const { famOut, chosenFam, rateOf } = S;
  const regimeSummary = searches.map((x) => ({ id: x.id, label: x.label, exit: x.exit, edge: edgeOf(x), oosPerMonth: x.chosenFam?.oosPerMonth ?? null, oosSE: x.chosenFam?.oosSE ?? null,
    oosWorst: x.chosenFam?.oosWorst ?? null, wfPerMonth: x.chosenFam?.wfPerMonth ?? null, fit: x.chosenFam?.fit ?? null, sentence: x.chosenFam?.fit ? describe(x.chosenFam.fit, x.exit) : null,
    positive: x.chosenFam ? `${x.chosenFam.perFold.filter((f) => f.finished && f.avg > 0).length}/${x.chosenFam.perFold.filter((f) => f.finished).length}` : null }));

  // Factor tables again, with the chosen exit (the page charts these).
  const factorsRule = S.id === "tp50" ? factors : FACTORS.map(([name, key, buckets]) => ({
    name, rows: bucketTable(units.map((u) => ({ c: u.c, tp: exitOf(P, u.c, S.exit, memo), hold: u.hold })).filter((u) => u.tp.how !== "open"), key, buckets),
  }));

  // 3. The recommendation: the chosen family's fit on all the data.
  const o = chosenFam?.fit ?? null;
  let rec = null;
  if (o) {
    const rule = { ...toRule(o), exit: S.exit };
    const fr = rateOf(o);
    const OFFSETS = [0, 2.5, 5, 7.5, 10, 12.5].map((d) => M.snaps[0].t + d * 864e5);
    const paths = OFFSETS.map((from) => ({ from, tr: simulate(P, rule, { memo, from }) }));
    const pms = paths.map((q) => q.tr.reduce((acc, t) => acc + t.x.ret, 0) / ((asOfT - q.from) / MONTH_MS));
    const wm = (tr) => Math.min(0, ...Object.values(stats(tr, months, P).byMonth));
    const one = paths[0].tr;
    const exits = [
      ["Take profit 50%", { tp: 0.5 }],
      ["50% + stop at 1.5×", { tp: 0.5, stop: 1.5 }],
      ["50% + stop at 2×", { tp: 0.5, stop: 2 }],
      ["50% + stop at 3×", { tp: 0.5, stop: 3 }],
      ["50% + out at 5 days left", { tp: 0.5, timeStop: 5 }],
      ["Take profit 75%", { tp: 0.25 }],
      ["Hold to expiry", {}],
    ].map(([label, exit]) => {
      const r = rate(unitsFor(rule, exit));
      const runs = OFFSETS.map((from) => simulate(P, { ...rule, exit }, { memo, from }));
      // By month: average return of the entries made that month (how a bad month hits this exit).
      const byM = {};
      for (const u of unitsFor(rule, exit)) (byM[istMonth(u.c.t)] ??= []).push(u.x.ret);
      return { label, exit, n: r.n, perMonth: r.rate, avg: r.avg, days: r.days, winRate: r.win, worstTrade: r.worst,
        worstMonthAvg: Math.min(...Object.values(byM).map(mean)), byMonthAvg: Object.fromEntries(Object.entries(byM).map(([k, v]) => [k, mean(v)])),
        pathPerMonth: mean(runs.map((tr, i) => tr.reduce((acc, t) => acc + t.x.ret, 0) / ((asOfT - OFFSETS[i]) / MONTH_MS))),
        pathWorst: Math.min(0, ...runs.flat().map((t) => t.x.ret)), dd: Math.min(...runs.map((tr) => drawdown(tr))) };
    });
    const ev = stats(everyTrade(P, rule, { memo }), months, P);
    const fins = chosenFam.perFold.filter((f) => f.finished);
    const posFolds = fins.filter((f) => f.avg > 0).length;
    const nExp = fins.length;
    const edge = chosenFam.oosPerMonth > 0.5 && posFolds >= Math.ceil(nExp * 0.75) && fr.avg > 0;
    // Graded on finished expiries (strikes on one expiry move together), not trades.
    const confidence = !edge ? "none" : nExp >= 10 && posFolds === nExp ? "high" : nExp >= 6 && posFolds >= nExp - 1 ? "medium" : "low";
    rec = {
      o, rule, sentence: describe(o, S.exit), family: chosenFam.id, familyLabel: chosenFam.label, regime: S.id, regimeLabel: S.label, needsStopRule: S.id !== "tp50", regimes: regimeSummary,
      est: { perMonth: fr.rate, avg: fr.avg, days: fr.days, avail: fr.avail, n: fr.n, strikes: fr.strikes, exps: fr.exps, winRate: fr.win, worstTrade: fr.worst },
      inSample: {
        perMonth: fr.rate, n: one.length, expiries: new Set(one.map((t) => t.c.exp)).size,
        pathPerMonth: mean(pms), pmMin: Math.min(...pms), pmMax: Math.max(...pms),
        winRate: fr.win, worstTrade: fr.worst, pathWorst: Math.min(0, ...paths.flatMap((q) => q.tr.map((t) => t.x.ret))),
        worstMonth: Math.min(...paths.map((q) => wm(q.tr))),
      },
      inSampleDD: Math.min(...paths.map((q) => drawdown(q.tr))),
      oos: { perMonth: chosenFam.oosPerMonth, avg: chosenFam.oosAvg, n: chosenFam.oosN, worstTrade: chosenFam.oosWorst, positive: chosenFam.oosPositive, folds: chosenFam.folds },
      oosSE: chosenFam.oosSE, perFold: chosenFam.perFold, wf: chosenFam.wf, wfPerMonth: chosenFam.wfPerMonth, stability: chosenFam.stability,
      every: pick(ev, ["n", "expiries", "winRate", "total", "avg", "worstTrade", "worstMonth", "byMonth"]),
      exits, edge, confidence, finishedExpiries: nExp, positiveExpiries: posFolds,
      trades: one.map(tradeRow), equity: equity(one, P), pathEquity: paths.map((q) => equity(q.tr, P)), pathFrom: OFFSETS,
      needsStop: fr.worst < -10,
    };
    // Vary one setting of the rule, keep the others.
    rec.sweeps = {
      conv: AXES.conv.map((v) => sweep({ ...o, conv: v }, `${v ? v + "+" : "any"}`, v === o.conv)),
      dte: AXES.dte.map((v) => sweep({ ...o, dte: v }, v[1] < 999 ? `${v[0]}–${v[1]}` : `${v[0]}+`, JSON.stringify(v) === JSON.stringify(o.dte))),
      cush: AXES.cush.map((v) => sweep({ ...o, cush: v }, `${v}%+`, v === o.cush)),
      gate: [["any", "ignored"], ["open", "respected"]].map(([v, l]) => sweep({ ...o, gate: v }, l, v === o.gate)),
      side: ["both", "PE", "CE", "trend"].map((v) => sweep({ ...o, side: v }, { both: "both", PE: "puts", CE: "calls", trend: "trend" }[v], v === o.side)),
    };
    rec.seq = Object.fromEntries(EXIT_KEYS.map(({ key, exit }) => [key, simulate(P, { ...rule, exit }, { memo }).map(tradeRow)]));
    rec.everyEntries = everyTrade(P, rule, { memo }).map(({ c }) => entryRow(c, M));
    function sweep(oo, label, chosen) { const r = rateOf(oo); return { label, chosen, n: r.n, strikes: r.strikes, perMonth: r.rate, avg: r.avg, worstTrade: r.worst, passes: okGuard(r) }; }
  }

  // Gate on vs off, every qualifying trade under the recommended rule with the gate ignored.
  let gateCmp = null;
  if (o) {
    const ev = everyTrade(P, { ...toRule({ ...o, gate: "any" }), exit: S.exit }, { memo });
    const grp = (f) => { const t = ev.filter(f); const fin = t.filter((x) => x.x.how !== "open"); return { n: t.length, expiries: new Set(t.map((x) => x.c.exp)).size, winRate: t.length ? t.filter((x) => x.x.ret > 0).length / t.length : null, avg: t.length ? mean(t.map((x) => x.x.ret)) : null, worst: t.length ? Math.min(...t.map((x) => x.x.ret)) : null, closed: fin.length }; };
    gateCmp = { open: grp((x) => x.c.gate === "none"), vrp: grp((x) => x.c.gate === "vrp" || x.c.gate === "both"), veto: grp((x) => x.c.gate === "veto" || x.c.gate === "both"), blocked: grp((x) => x.c.gate !== "none") };
  }

  // 4. Passing now.
  const now = o ? passingNow(P, toRule(o)) : null;

  const result = {
    name: NAMES[id] ?? id, months, snapshots: P.snaps.length, firstT: M.snaps[0].t, lastT: M.snaps.at(-1).t,
    expiries, finished: expiries.filter((e) => P.finished(e)), lotUnits: M.lotUnits,
    factors, factorsRule, factorsExit: S.label, families: famOut.map((f) => ({ ...pick(f, ["id", "label", "free", "members", "oosPerMonth", "oosSE", "oosAvg", "oosN", "oosWorst", "oosPositive", "folds", "wfPerMonth", "stability"]), perFold: f.perFold, wf: f.wf, fit: f.fit, fitSentence: f.fit ? describe(f.fit) : null })),
    chosenFamily: chosenFam?.id ?? null, rec, gate: gateCmp, now,
  };
  console.error(`${id}: ${Date.now() - t0} ms · ${rec ? rec.sentence : "no rule"} · OOS ${f2(rec?.oos.perMonth)}%/mo · IS ${f2(rec?.inSample.perMonth)}%/mo · ${rec?.confidence}`);
  return result;
}

if (!isMainThread) {
  parentPort.postMessage(researchMetal(workerData.id));
} else {
  // One worker per commodity (they are independent); the cross-commodity
  // parts below need only each commodity's prepared candidates and its rule.
  const outs = await Promise.all(METALS.map((id) => new Promise((ok, fail) => {
    const w = new Worker(new URL(import.meta.url), { workerData: { id }, argv: process.argv.slice(2) });
    w.on("message", ok); w.on("error", fail);
  })));
  METALS.forEach((id, i) => { if (outs[i]) { results[id] = outs[i]; preps[id] = prepare(ds.metals[id], asOfT, ds.meta.cols); } });
  for (const id of METALS) { const r = results[id]?.rec; console.error(`${id}: ${r ? r.sentence : "no rule"} · OOS ${f2(r?.oos.perMonth)}%/mo · IS ${f2(r?.inSample.perMonth)}%/mo · ${r?.confidence}`); }
  main();
}


function pick(o, keys) { const r = {}; for (const k of keys) r[k] = o[k]; return r; }
function fromId(s) {
  const m = /^c(\d+)\|d(\d+)-(\d+)\|k(\d+)\|g(\w+)\|s(\w+)$/.exec(s);
  return { conv: +m[1], dte: [+m[2], +m[3]], cush: +m[4], gate: m[5], side: m[6] };
}
function entryRow(c, M) {
  const row = { k: c.key, expiry: c.exp, strike: c.strike, type: c.type };
  return {
    ...row, at: c.t, conv: c.conv, dte: c.dte, prem: c.prem, credit: c.credit, margin: c.margin, pop: c.pop, fut: c.fut,
    cush: +c.cushPct.toFixed(1), sigma: c.sigma, rom: +c.rom.toFixed(2), yr: Math.round(c.yr), gate: c.gate, slot: c.slot, score: c.score,
    ...exitMarks(M.series[c.key], c.t, c.prem, c.exp), now: nowOf(M, { ...row, t: c.t }, asOfT, M.snaps.at(-1).t),
  };
}
function tradeRow({ c, x }) {
  return {
    t: c.t, exp: c.exp, strike: c.strike, type: c.type, conv: c.conv, dte: c.dte, cushPct: +c.cushPct.toFixed(1), fut: c.fut, slot: c.slot, credit: c.credit,
    sigma: c.sigma, prem: c.prem, margin: c.margin, rom: +c.rom.toFixed(2), yr: Math.round(c.yr), pop: c.pop, gate: c.gate,
    exitT: x.t === Infinity ? null : x.t, exitPx: +x.px.toFixed(2), how: x.how, ret: +x.ret.toFixed(2), pnl: Math.round(x.pnl), dip: +x.dip.toFixed(2),
  };
}
function equity(trades, P) {
  let eq = 0;
  return [...trades].sort((a, b) => (a.x.t === Infinity ? P.asOfT : a.x.t) - (b.x.t === Infinity ? P.asOfT : b.x.t))
    .map(({ x }) => { eq += x.ret; return [x.t === Infinity ? P.asOfT : x.t, +eq.toFixed(2)]; });
}

/** Does any strike meet `rule` on the latest snapshot? If not, what fails. */
function passingNow(P, rule) {
  const s = P.snaps.at(-1);
  const pass = s.cands.filter((c) => passes(rule, c)).sort((a, b) => b.yr - a.yr);
  const card = (c) => ({ strike: c.strike, type: c.type, exp: c.exp, conv: c.conv, dte: c.dte, cushPct: +c.cushPct.toFixed(1), sigma: c.sigma, prem: c.prem, credit: c.credit, margin: c.margin, rom: +c.rom.toFixed(2), yr: Math.round(c.yr), pop: c.pop, gate: c.gate });
  if (pass.length) {
    const best = pass[0];
    // When it first qualified: walk back while this strike kept passing.
    let since = s.t;
    for (let i = P.snaps.length - 1; i >= 0; i--) {
      const c = P.snaps[i].cands.find((x) => x.key === best.key);
      if (!c || !passes(rule, c)) break;
      since = P.snaps[i].t;
    }
    return { at: s.t, ok: true, best: { ...card(best), since }, others: pass.slice(1, 4).map(card) };
  }
  // Nothing passes: the strike that comes closest, and every condition it fails.
  const why = (c) => {
    const f = [];
    if (c.conv < (rule.convMin ?? 0)) f.push(`CONV ${c.conv} < ${rule.convMin}`);
    if (c.dte < (rule.dteMin ?? 0)) f.push(`${c.dte} days < ${rule.dteMin}`);
    if (c.dte > (rule.dteMax ?? 999)) f.push(`${c.dte} days > ${rule.dteMax}`);
    if (rule.cushMin != null && !(c.cushPct >= rule.cushMin)) f.push(`cushion ${c.cushPct.toFixed(1)}% < ${rule.cushMin}%`);
    if (rule.gate === "open" && c.gate !== "none") f.push(`gate blocking (${c.gate === "vrp" ? "VRP negative" : c.gate === "veto" ? "event veto" : "VRP + veto"})`);
    if (rule.side === "PE" && c.type !== "PE") f.push("puts only");
    if (rule.side === "CE" && c.type !== "CE") f.push("calls only");
    if (rule.side === "trend" && !passes({ side: "trend" }, c)) f.push(c.score <= -1 ? "calls only (bearish read)" : "puts only (bullish read)");
    return f;
  };
  const ranked = s.cands.map((c) => ({ c, f: why(c) })).sort((a, b) => a.f.length - b.f.length || b.c.conv - a.c.conv);
  const near = ranked[0];
  return { at: s.t, ok: false, nearest: near ? { ...card(near.c), fails: near.f } : null, listed: s.cands.length };
}

function main() {
// ---------------------------------------------------------------------------
// All recommended: each commodity under its own rule, one position at a time
// across all four. When two qualify on the same run, the better out-of-sample
// record goes first; the other is recorded as skipped.
// ---------------------------------------------------------------------------
const order = METALS.filter((id) => results[id]?.rec?.edge).sort((a, b) => results[b].rec.oos.perMonth - results[a].rec.oos.perMonth);
function combinedRun(exitFor) {
  const res = { trades: [], skipped: [] };
  const evs = [];
  for (const id of order) for (const s of preps[id].snaps) evs.push({ id, s });
  evs.sort((a, b) => a.s.t - b.s.t);
  const sold = new Set();
  let busy = -Infinity, i = 0;
  while (i < evs.length) {
    // One data run: snapshots of different commodities within 3 minutes.
    let j = i; while (j < evs.length && evs[j].s.t - evs[i].s.t < 180e3) j++;
    const group = evs.slice(i, j); i = j;
    if (group[0].s.t < busy) continue;
    const hits = [];
    for (const id of order) {
      const g = group.find((x) => x.id === id);
      if (!g) continue;
      const rule = results[id].rec.rule;
      let best = null;
      for (const c of g.s.cands) if (!sold.has(`${id}|${c.key}`) && passes(rule, c) && c.margin > 0 && (!best || c.yr > best.yr)) best = c;
      if (best) hits.push({ id, c: best });
    }
    if (!hits.length) continue;
    const [take, ...rest] = hits;
    const x = exitOf(preps[take.id], take.c, exitFor(take.id), combinedMemo);
    sold.add(`${take.id}|${take.c.key}`);
    res.trades.push({ metal: take.id, ...tradeRow({ c: take.c, x }) });
    for (const r of rest) res.skipped.push({ t: r.c.t, metal: r.id, strike: r.c.strike, type: r.c.type, exp: r.c.exp, conv: r.c.conv, for: take.id });
    busy = x.t === Infinity ? Infinity : x.t + 1;
    if (busy === Infinity) break;
  }
  return res;
}
const combinedMemo = new Map();
const combined = { order, ...combinedRun((id) => results[id].rec.rule.exit) };
combined.seq = Object.fromEntries(EXIT_KEYS.map(({ key, exit }) => [key, combinedRun(() => exit).trades]));
{
  const months = order.length ? (asOfT - Math.min(...order.map((id) => results[id].firstT))) / MONTH_MS : 1;
  const byMonth = {};
  for (const t of combined.trades) { const m = istMonth(t.exitT ?? asOfT); byMonth[m] = (byMonth[m] ?? 0) + t.ret; }
  const rets = combined.trades.map((t) => t.ret);
  combined.stats = { n: rets.length, perMonth: rets.reduce((a, b) => a + b, 0) / months, winRate: rets.filter((r) => r > 0).length / (rets.length || 1), worstTrade: Math.min(0, ...rets), worstMonth: Math.min(0, ...Object.values(byMonth)), byMonth };
}

const out = { asOfT, asOfDay, builtAt: new Date().toISOString(), grid: AXES, defaults: DEFAULT, families: FAMILIES, minTrades: MIN_TRADES, minExpiries: MIN_EXP, metals: results, combined };
writeFileSync(join(OUT, "research.json"), JSON.stringify(out));
// The rules the Telegram trade alerts read (scripts/trade-alerts.mjs). It is
// committed, and changes only when this research is rerun AND the result is
// committed, so a refit never changes the alerts without the owner seeing it.
const PRESETS = resolve(arg("presets", "research/presets.json"));
const presets = {
  asOfDay, builtAt: out.builtAt, pick: "yr", across: "best",
  note: "One position at a time. Each run with no open position sells the qualifying strike with the best promised return per year across every commodity with an edge; each commodity's own rule decides what qualifies and how it exits.",
  rules: Object.fromEntries(Object.entries(results).filter(([, m]) => m.rec?.edge).map(([id, m]) => {
    const r = m.rec;
    return [id, {
      ...r.rule, sentence: r.sentence, confidence: r.confidence,
      oosPerMonth: +r.oos.perMonth.toFixed(2), oosSE: +r.oosSE.toFixed(2), wfPerMonth: +r.wfPerMonth.toFixed(2),
      worstTrade: +r.est.worstTrade.toFixed(1), positive: `${r.positiveExpiries}/${r.finishedExpiries}`,
    }];
  })),
};
writeFileSync(PRESETS, JSON.stringify(presets, null, 1) + "\n");
mkdirSync(dirname(MD), { recursive: true });
writeFileSync(MD, markdown(out));
console.error(`wrote ${join(OUT, "research.json")}, ${MD} and ${PRESETS}`);
}


// ---------------------------------------------------------------------------
// Write-up
// ---------------------------------------------------------------------------
function markdown(R) {
  const L = [];
  const p = (s = "") => L.push(s);
  const months = (o) => Object.entries(o ?? {}).sort().map(([k, v]) => `${k.slice(5)}: ${f1(v)}`).join(" · ");
  p(`# Recommended sell settings per commodity — data to ${R.asOfDay}`);
  p();
  p(`Generated by \`scripts/ledger-research.mjs\` from \`scripts/ledger-build.mjs\`'s replay of every archived snapshot through the Sell tab's own screen (\`src/lib/sellView.ts\`). All returns are **% of the broker's flat margin per lot** (\`margin.notionalShare\`), so they scale linearly with lots. Exit is **take profit at 50%** unless stated. **No brokerage, taxes or slippage.**`);
  p();
  p(`## Method`);
  p();
  p(`- **Entries.** Every strike the Sell tab listed (top 8 per side, every open expiry). An *entry* is a strike's first qualifying listing on an IST day.`);
  p(`- **Score = expected one-position return per month** = average return per entry ÷ average days held × 30.44 × share of trading days on which anything qualified. That is the rate of a trader who holds one position and sells again as soon as it closes. It is used instead of one simulated path because one path takes only 6–16 trades in four months and its result depends on which trade happened to be open when November's crash came (a first version of this search, scored on the path, picked rules that showed ~10% a month while their distinct trades included −149% losers and walk-forward said −5%).`);
  p(`- **Grid.** CONV ${R.grid.conv.join("/")}, days ${R.grid.dte.map((d) => (d[1] < 999 ? d.join("–") : d[0] + "+")).join(" / ")}, cushion ${R.grid.cush.join("/")}% out of the money, gate any/open, side both or with the direction score (fixed puts-only or calls-only rules are excluded: the whole sample is a falling market, so they only encode its direction): ${allConfigs.length} rules per commodity in five nested families (CONV → +days → +cushion → +gate → +side, at most five free settings).`);
  p(`- **Validation.** Leave one expiry out: for each expiry, the family's best rule is fitted on the *other* expiries' entries and then scored on that expiry's entries. Pooled over expiries that is the out-of-sample figure. Walk-forward by month is the second check. The simplest family within one standard error of the best out-of-sample result wins; its fit on all the data is the rule.`);
  p(`- **Guardrails.** ${R.minTrades}+ distinct strikes on ${R.minExpiries}+ expiries. "Edge" needs out of sample > 0.5%/month, at least 3 in 4 finished held-out expiries positive, and a positive average entry. Confidence: high = 10+ finished expiries, all positive out of sample; medium = 6+, at most one negative; else low. Strikes on one expiry win or lose together, so the expiry count is the real sample size.`);
  p(`- **Exit comparisons** use the same entries. The one-position simulation (six start dates 2.5 days apart) is reported for illustration and for the worst month; its sequences are what the ledger page shows.`);
  p();
  p(`## Verdict`);
  p();
  p(`| Commodity | Rule | Out of sample, %/month per lot | In sample | Per trade (avg) | Win rate | Worst trade | Worst month (one position) | Confidence |`);
  p(`|---|---|---|---|---|---|---|---|---|`);
  for (const id of Object.keys(R.metals)) {
    const m = R.metals[id], r = m.rec;
    if (!r) { p(`| ${m.name} | no rule passed the guardrails | – | – | – | – | – | – | – |`); continue; }
    p(`| ${m.name} | ${r.edge ? r.sentence : `**no edge found — don't trade it on this screen** (best tried: ${r.sentence})`} | ${f2(r.oos.perMonth)} ± ${f2(r.oosSE)} | ${f2(r.est.perMonth)} | ${f2(r.est.avg)}% over ${f1(r.est.days)} days | ${pct(r.est.winRate)} | ${f1(r.est.worstTrade)}% | ${f1(r.inSample.worstMonth)}% | ${r.confidence} (${r.positiveExpiries}/${r.finishedExpiries} finished expiries positive) |`);
  }
  p();
  const c = R.combined;
  p(`**All recommended**, one position at a time across commodities (priority ${c.order.join(" → ") || "none"}), the exact path from the first snapshot: ${c.stats.n} trades, ${f2(c.stats.perMonth)}%/month, worst trade ${f1(c.stats.worstTrade)}%, worst month ${f1(c.stats.worstMonth)}%; ${c.skipped.length} qualifying sales skipped because another commodity was held.`);
  p();
  for (const id of Object.keys(R.metals)) {
    const m = R.metals[id], r = m.rec;
    p(`## ${m.name}`);
    p();
    p(`${m.snapshots} fresh snapshots, ${new Date(m.firstT).toISOString().slice(0, 10)} → ${new Date(m.lastT).toISOString().slice(0, 10)} (${f1(m.months)} months); expiries finished: ${m.finished.join(", ") || "none"}.`);
    p();
    if (r) {
      p(`**Rule (${r.familyLabel}):** ${r.sentence}. ${r.edge ? `Confidence **${r.confidence}**.` : "**No edge found.**"}`);
      p();
      p(`| | entries | %/month | avg per trade | win | worst trade |`);
      p(`|---|---|---|---|---|---|`);
      p(`| In sample (fit on everything) | ${r.est.n} (${r.est.strikes} strikes, ${r.est.exps} expiries) | ${f2(r.est.perMonth)} | ${f2(r.est.avg)} | ${pct(r.est.winRate)} | ${f1(r.est.worstTrade)} |`);
      p(`| Out of sample (leave one expiry out) | ${r.oos.n} | ${f2(r.oos.perMonth)} ± ${f2(r.oosSE)} | ${f2(r.oos.avg)} | | ${f1(r.oos.worstTrade)} |`);
      p(`| Walk-forward by month | | ${f2(r.wfPerMonth)} | | | |`);
      p(`| One position at a time, six start dates | ${r.inSample.n} trades | ${f2(r.inSample.pathPerMonth)} (${f2(r.inSample.pmMin)} to ${f2(r.inSample.pmMax)}) | | | ${f1(r.inSample.pathWorst)} |`);
      p(`| Every strike once, first qualifying moment | ${r.every.n} | | ${f2(r.every.avg)} | ${pct(r.every.winRate)} | ${f1(r.every.worstTrade)} |`);
      p();
      p(`Held-out expiries (rule fitted without them): ${r.perFold.map((f) => `${f.exp}${f.finished ? "" : "*"} avg ${f2(f.avg)}% × ${f.n}, worst ${f1(f.worst)}`).join(" · ")}. (* still running.) Same rule picked in ${r.stability} folds.`);
      p();
      p(`Walk-forward: ${r.wf.map((w) => `${w.month} ${f2(w.rate)}%/mo (${w.n})`).join(" · ")}.`);
      p();
      p(`Exits on the same entries:`);
      p();
      p(`| Exit | entries | win | %/month | avg per trade | days held | worst trade | worst entry-month avg | one position %/month | one position worst | drawdown |`);
      p(`|---|---|---|---|---|---|---|---|---|---|---|`);
      for (const e of r.exits) p(`| ${e.label} | ${e.n} | ${pct(e.winRate)} | ${f2(e.perMonth)} | ${f2(e.avg)} | ${f1(e.days)} | ${f1(e.worstTrade)} | ${f1(e.worstMonthAvg)} | ${f2(e.pathPerMonth)} | ${f1(e.pathWorst)} | ${f1(e.dd)} |`);
      p();
      p(`Varying one setting (score %/month · distinct strikes): CONV ${r.sweeps.conv.map((x) => `${x.label} ${f1(x.perMonth)}${x.chosen ? "✅" : ""}`).join(", ")} · days ${r.sweeps.dte.map((x) => `${x.label} ${f1(x.perMonth)}${x.chosen ? "✅" : ""}`).join(", ")} · cushion ${r.sweeps.cush.map((x) => `${x.label} ${f1(x.perMonth)}${x.chosen ? "✅" : ""}`).join(", ")} · gate ${r.sweeps.gate.map((x) => `${x.label} ${f1(x.perMonth)}${x.chosen ? "✅" : ""}`).join(", ")} · side ${r.sweeps.side.map((x) => `${x.label} ${f1(x.perMonth)}${x.chosen ? "✅" : ""}`).join(", ")}.`);
      p();
    }
    p(`Families (out of sample):`);
    p();
    p(`| Family | rules | OOS %/month | ± SE | OOS avg per trade | OOS worst trade | held-out expiries positive | walk-forward | same pick | fit on all data |`);
    p(`|---|---|---|---|---|---|---|---|---|---|`);
    for (const f of m.families) p(`| ${f.label}${f.id === m.chosenFamily ? " ✅" : ""} | ${f.members} | ${f2(f.oosPerMonth)} | ${f2(f.oosSE)} | ${f2(f.oosAvg)} | ${f1(f.oosWorst)} | ${f.oosPositive}/${f.folds} | ${f2(f.wfPerMonth)} | ${f.stability} | ${f.fitSentence ?? "none passed"} |`);
    p();
    if (m.gate) {
      const g = m.gate;
      p(`**Gate** (every strike once under the rule with the gate ignored): open ${g.open.n} trades, avg ${f2(g.open.avg)}%, worst ${f1(g.open.worst)}% · blocked ${g.blocked.n} trades on ${g.blocked.expiries} expiries, avg ${f2(g.blocked.avg)}%, worst ${f1(g.blocked.worst)}% (VRP ${g.vrp.n}, veto ${g.veto.n}).`);
      p();
    }
    p(`One factor at a time — each strike's first listing each day, everything listed, take profit at 50%:`);
    p();
    for (const fct of m.factors) {
      p(`**${fct.name}**`);
      p();
      p(`| bucket | n | expiries | win | avg % | held to expiry % | /YR made | /YR promised | worst | worst dip |`);
      p(`|---|---|---|---|---|---|---|---|---|---|`);
      for (const b of fct.rows) if (b.n) p(`| ${b.label} | ${b.n} | ${b.expiries} | ${pct(b.winRate)} | ${f2(b.avg)} | ${f2(b.avgHold)} | ${Math.round(b.yrMade)} | ${Math.round(b.yrPromised)} | ${f1(b.worst)} | ${f1(b.dip)} |`);
      p();
    }
  }
  return L.join("\n");
}
