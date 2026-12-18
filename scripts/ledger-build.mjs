// Sell Backtest Ledger — step 1 of 3: replay the snapshot archive.
//
// Walks every archived snapshot on origin/main through the Sell tab's own
// screen (src/lib/sellView.ts, the code the tab and the alerts use), skipping
// the snapshots the alerts skip (stale, no live chain, outside MCX hours,
// unchanged chain: `freshness` in scripts/alerts.mjs). It writes:
//
//   dataset.json  every fresh snapshot of every commodity, with every strike the
//                 Sell tab listed on every open expiry (top 8 per side) and the
//                 features at that moment, plus the FULL price path of every
//                 strike ever listed (every later chain mark until expiry), so
//                 any exit rule can be simulated without replaying again.
//   alerts.json   every 🔔 NEW the current Telegram rules would have sent,
//                 replayed through the real alert engine (run()).
//
// Then `scripts/ledger-research.mjs` searches for per-commodity rules and
// `scripts/ledger-page.mjs` builds the page.
//
//   git fetch --depth=5000 origin main
//   npx vite-node scripts/ledger-build.mjs [--since 2026-08-11] [--out .ledger] [--no-alerts]
//
// Nothing here changes how anything is scored: it only calls the screen.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { METAL_IDS } from "../src/lib/metals.mjs";
import { sellView } from "../src/lib/sellView.ts";
import {
  DEFAULT_MIN_DTE, DEFAULT_MOVE_MIN, DEFAULT_THRESHOLD, DEFAULT_TOP_N, freshness, run,
} from "./alerts.mjs";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : dflt;
};
const SINCE = arg("since", "2026-08-11");
const OUT = resolve(arg("out", ".ledger"));
const WITH_ALERTS = !process.argv.includes("--no-alerts");
const REPO = resolve(new URL("..", import.meta.url).pathname);

const git = (...a) => execFileSync("git", ["-C", REPO, ...a], {
  encoding: "utf8", maxBuffer: 512 << 20, stdio: ["ignore", "pipe", "ignore"],
});
const show = (sha, id) => {
  try { return git("show", `${sha}:public/data/${id}.json`); } catch { return null; }
};

const commits = git("log", "origin/main", "--reverse", `--since=${SINCE}`, "--format=%H %cI", "--",
  ...METAL_IDS.map((id) => `public/data/${id}.json`))
  .trim().split("\n").filter(Boolean).map((l) => l.split(" "));
console.error(`${commits.length} data commits since ${SINCE}`);

// ---------------------------------------------------------------------------
// Dataset
// ---------------------------------------------------------------------------
// Per commodity:
//   snaps[]: { t, score, regime, ex: [{ exp, dte, fut, slot, vrp, veto, vrpVal }],
//              c: [[ex, strike, ce, conv, prem, credit, margin, pop, cushSigma, iv, tabRank, touch]] }
//   series:  "exp|strike|type" → [[t, ltp], …]   every mark from first listing on
//   lastFut: exp → last future captured (any day); settle: exp → last future on or before expiry day
const C = { EX: 0, STRIKE: 1, CE: 2, CONV: 3, PREM: 4, CREDIT: 5, MARGIN: 6, POP: 7, SIGMA: 8, IV: 9, TAB: 10, TOUCH: 11 };
const ds = { meta: { since: SINCE, commits: commits.length, cols: C }, metals: {} };
for (const id of METAL_IDS) ds.metals[id] = { snaps: [], series: {}, lastFut: {}, settle: {}, lotUnits: null, symbol: null };
const prev = {};
const istDay = (t) => new Date(t + 5.5 * 3600e3).toISOString().slice(0, 10);
const r2 = (x, d = 2) => (Number.isFinite(x) ? +x.toFixed(d) : null);

let done = 0;
for (const [sha] of commits) {
  for (const id of METAL_IDS) {
    const raw = show(sha, id);
    if (!raw) continue;
    const snap = JSON.parse(raw);
    const f = freshness(snap, prev[id]);
    if (!f.fresh) continue;
    const at = f.lastLiveAt, t = Date.parse(at), day = istDay(t);
    const { live, ...mcx } = snap;
    let v;
    try { v = sellView(live, mcx, prev[id]?.regime, new Date(at)); } catch (e) { console.error(id, sha.slice(0, 8), e.message); continue; }
    prev[id] = { lastLiveAt: at, fingerprint: f.fingerprint, regime: v.regime.regime };
    const M = ds.metals[id];
    M.symbol ??= snap.mcx?.symbol ?? null;

    // Marks: every chain row of every expiry, for strikes already listed.
    const bundles = mcx.expiries?.length ? mcx.expiries
      : [{ optionExpiry: mcx.mcx?.optionExpiry, fut: mcx.mcx?.fut, chain: mcx.options?.chain }];
    for (const b of bundles) {
      if (!b.optionExpiry) continue;
      if (b.fut != null) { M.lastFut[b.optionExpiry] = b.fut; if (day <= b.optionExpiry) M.settle[b.optionExpiry] = b.fut; }
      for (const o of b.chain ?? []) {
        if (o.ltp == null || !(o.ltp >= 0)) continue;
        M.series[`${b.optionExpiry}|${o.strike}|${o.type}`]?.push([t, o.ltp]);
      }
    }

    // Listings: what the Sell tab showed on every expiry still tradable.
    const open = v.expiries.filter((e) => e.optionExpiry && (e.optionDte ?? 0) > 0)
      .sort((a, b) => a.optionExpiry.localeCompare(b.optionExpiry));
    const ex = [], c = [];
    open.forEach((e, slot) => {
      M.lotUnits ??= e.screen.lotUnits;
      const g = e.gates ?? {};
      ex.push({ exp: e.optionExpiry, dte: e.optionDte, fut: e.fut, slot,
        vrp: !!g.vrp?.blocked, veto: !!g.events?.vetoed, vrpVal: r2(g.vrp?.vrp ?? null, 1) });
      for (const side of ["PE", "CE"]) {
        e.shown[side].forEach((x, tab) => {
          const key = `${e.optionExpiry}|${x.strike}|${x.type}`;
          if (!M.series[key]) M.series[key] = [[t, x.premium]];
          c.push([ex.length - 1, x.strike, x.type === "CE" ? 1 : 0, x.conv, x.premium, Math.round(x.credit),
            Math.round(x.marginPerLot), r2(x.pOtm, 3), r2(x.cushion), r2(x.iv, 4), tab, r2(x.touch, 3)]);
        });
      }
    });
    M.snaps.push({ t, score: r2(v.score ?? 0), regime: v.regime.regime, ex, c });
  }
  if (++done % 500 === 0) console.error(`  ${done}/${commits.length}`);
}

let first = Infinity, last = 0;
for (const id of METAL_IDS) {
  const s = ds.metals[id].snaps;
  if (s.length) { first = Math.min(first, s[0].t); last = Math.max(last, s.at(-1).t); }
  console.error(`${id}: ${s.length} fresh snapshots, ${Object.keys(ds.metals[id].series).length} strikes listed`);
}
ds.meta.firstT = first; ds.meta.lastT = last; ds.meta.builtAt = new Date().toISOString();
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "dataset.json"), JSON.stringify(ds));

// ---------------------------------------------------------------------------
// Alerts: the current Telegram rules, replayed through the real engine.
// ---------------------------------------------------------------------------
if (WITH_ALERTS) {
  const root = mkdtempSync(join(tmpdir(), "ledger-alerts-"));
  const dataDir = join(root, "d"); mkdirSync(dataDir);
  const alerts = [];
  for (const [sha, at] of commits) {
    for (const id of METAL_IDS) {
      const raw = show(sha, id);
      if (raw) writeFileSync(join(dataDir, `${id}.json`), raw); else rmSync(join(dataDir, `${id}.json`), { force: true });
    }
    const now = new Date(Date.parse(at) + 30_000);
    await run({
      dataDir, stateDir: join(root, "s"), now,
      threshold: DEFAULT_THRESHOLD, minDte: DEFAULT_MIN_DTE, topN: DEFAULT_TOP_N, moveMin: DEFAULT_MOVE_MIN,
      log: () => {}, send: () => {},
      onEvents: (evs) => { for (const e of evs) if (e.kind === "NEW") alerts.push({ t: now.getTime(), metal: e.row.metal, expiry: e.row.expiry, strike: e.row.strike, type: e.row.type, conv: e.row.conviction, dte: e.row.dte, prem: e.row.ltp, block: e.row.block ?? null }); },
    });
  }
  rmSync(root, { recursive: true, force: true });
  writeFileSync(join(OUT, "alerts.json"), JSON.stringify({
    rules: { threshold: DEFAULT_THRESHOLD, minDte: DEFAULT_MIN_DTE, topN: DEFAULT_TOP_N, moveMin: DEFAULT_MOVE_MIN },
    alerts,
  }));
  console.error(`alerts: ${alerts.length} NEW`);
}
console.error(`wrote ${OUT}`);
