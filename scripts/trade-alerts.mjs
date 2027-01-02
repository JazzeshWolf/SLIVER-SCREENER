// ---------------------------------------------------------------------------
// Telegram TRADE alerts: the "All recommended" preset of the Sell Backtest
// Ledger, sent as one position at a time (owner's call, 2027-01-02: "make the
// telegram alerts the same as this", replacing the CONV-60 watch list).
//
// Each run, with the snapshots the alerts already judged fresh:
//   - an open position is re-marked from its own chain: at or under its target
//     (the 50% take-profit) → ✅ TARGET; at or over its stop (the rule's
//     multiple of the sale price) → 🛑 STOP; past its expiry → ⌛ EXPIRED,
//     settled at intrinsic value against the last future seen;
//   - with no position open (and none closed this same run), the strike with
//     the best promised return per year among every commodity's qualifying
//     strikes is sold → 🎯 SELL, with its stop, target, margin, ROM, POP and
//     why it qualifies.
//
// What qualifies is decided by research/presets.json, written by
// scripts/ledger-research.mjs and committed: each commodity's entry filters and
// exit, with the backtest figures the card quotes. The check itself is the
// backtest's own `passes()` (scripts/ledger/sim.mjs), so the alerts send what
// was tested. Picking across commodities by return per year (not a fixed
// priority) replayed better over the archive: 13.8–17.3% a month per lot from
// eight start dates vs 10.6–17.9%, worst month −10% vs −21%, and it rotates
// (silver 24, gold 6, copper 5 trades) instead of trading gold only.
//
// The bot assumes the alerted sale was made at the alerted price and follows
// that position until it exits; it cannot know about fills or skipped trades.
// Its stop is checked only when a snapshot lands (every ~10 minutes) and can be
// gapped through, so every SELL card asks for a real stop-loss order.
//
// Plain JS, importable by plain `node` (the test workflow's --mock path).
// ---------------------------------------------------------------------------

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { METALS } from "../src/lib/metals.mjs";
import { passes } from "./ledger/sim.mjs";

const BRAND = "⚖️ MCX";
const SCREENER_URL = "https://jazzeshwolf.github.io/SLIVER-SCREENER/";
const LEDGER_URL = "https://claude.ai/artifact/1bXNv2d2qV5vxYRraJ1eJi";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY = 86400e3;
const IST = 5.5 * 3600e3;
const istDate = (t) => new Date(t + IST).toISOString().slice(0, 10);
const istTime = (t) => new Date(t + IST).toISOString().slice(11, 16);
const dm = (ymd) => `${Number(ymd.slice(8, 10))} ${MONTHS[Number(ymd.slice(5, 7)) - 1]}`;
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const PRESETS_PATH = resolve(new URL("..", import.meta.url).pathname, "research/presets.json");

/** The committed rules (see scripts/ledger-research.mjs). */
export function loadPresets(path = process.env.ALERT_PRESETS ?? PRESETS_PATH) {
  if (!existsSync(path)) throw new Error(`trade alerts need ${path} (npm run ledger:research writes it)`);
  return JSON.parse(readFileSync(path, "utf8"));
}

// --- formatting -------------------------------------------------------------

/** A premium as MCX quotes it: whole rupees above 1,000, else up to 2 decimals. */
export function px(x) {
  if (x == null || !Number.isFinite(x)) return "–";
  if (Math.abs(x) >= 1000) return Math.round(x).toLocaleString("en-IN");
  if (Math.abs(x) >= 100) return (+x.toFixed(1)).toLocaleString("en-IN", { maximumFractionDigits: 1 });
  return x.toFixed(2);
}
const inr = (n) => `${n < 0 ? "−" : ""}₹${Math.round(Math.abs(n)).toLocaleString("en-IN")}`;
const sinr = (n) => `${n > 0 ? "+" : ""}${inr(n)}`;
const spct = (n, d = 1) => `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n).toFixed(d)}%`;
const pad = (s, n) => String(s).padStart(n);
const dirLabel = (score) => (score <= -1 ? `bearish (${score.toFixed(1)})` : score >= 1 ? `bullish (+${score.toFixed(1)})` : `neutral (${score >= 0 ? "+" : ""}${score.toFixed(1)})`);
const GATE_TEXT = { none: "open", vrp: "VRP negative", veto: "event veto", both: "VRP negative + event veto" };

// --- candidates from one commodity's sell view ------------------------------

/**
 * Every strike the Sell tab lists on every open expiry, with the features the
 * rules test — built exactly as scripts/ledger-build.mjs + sim.mjs prepare()
 * build them for the backtest (credit and margin rounded to the rupee).
 */
export function candidatesFromView(id, view) {
  const m = METALS[id];
  const out = [];
  const open = view.expiries.filter((e) => e.optionExpiry && (e.optionDte ?? 0) > 0)
    .sort((a, b) => a.optionExpiry.localeCompare(b.optionExpiry));
  open.forEach((e, slot) => {
    const g = e.gates ?? {};
    const vrp = !!g.vrp?.blocked, veto = !!g.events?.vetoed;
    const gate = vrp && veto ? "both" : vrp ? "vrp" : veto ? "veto" : "none";
    for (const side of ["PE", "CE"]) e.shown[side].forEach((x, tab) => {
      const credit = Math.round(x.credit), margin = Math.round(x.marginPerLot);
      const rom = margin > 0 ? (credit / margin) * 100 : 0;
      out.push({
        metal: id, emoji: m.emoji, symbol: null, key: `${e.optionExpiry}|${x.strike}|${x.type}`,
        exp: e.optionExpiry, slot, dte: e.optionDte, fut: e.fut, strike: x.strike, type: x.type,
        conv: x.conv, prem: x.premium, credit, margin, pop: x.pOtm, sigma: x.cushion, tab,
        lotUnits: e.screen.lotUnits, rom, yr: e.optionDte > 0 ? (rom * 365) / e.optionDte : 0,
        cushPct: e.fut ? ((x.type === "CE" ? x.strike - e.fut : e.fut - x.strike) / e.fut) * 100 : null,
        gate, score: view.score ?? 0,
      });
    });
  });
  return out;
}

/** Last price and future for one strike from a snapshot's chains. */
export function markFromSnap(snap, exp, strike, type) {
  const bundles = snap?.expiries?.length ? snap.expiries
    : [{ optionExpiry: snap?.mcx?.optionExpiry, fut: snap?.mcx?.fut, chain: snap?.options?.chain }];
  const b = bundles.find((x) => x.optionExpiry === exp);
  if (!b) return null;
  const o = (b.chain ?? []).find((r) => r.strike === strike && r.type === type);
  return { ltp: o && o.ltp != null && o.ltp >= 0 ? o.ltp : null, fut: b.fut ?? null };
}

const intrinsic = (type, strike, fut) => (fut == null ? 0 : Math.max(0, type === "CE" ? fut - strike : strike - fut));

// --- one step -----------------------------------------------------------------

export const emptyTrade = (since) => ({ open: null, sold: {}, history: [], since });

/**
 * One run of the trade alerts. Pure: returns the next trade state and the
 * events; never mutates its inputs.
 *   fresh: Map metal → { cands, snap, symbol } for the commodities fresh this run
 *   presets: research/presets.json · today: IST date · now: ms
 */
export function stepTrade(trade, { fresh, presets, today, now }) {
  const next = { ...trade, sold: { ...trade.sold }, history: [...trade.history] };
  for (const [k, exp] of Object.entries(next.sold)) if (exp < today) delete next.sold[k];
  const events = [];
  let closedNow = false;

  const pos = trade.open ? { ...trade.open } : null;
  if (pos) {
    const f = fresh.get(pos.metal);
    if (f) {
      const mk = markFromSnap(f.snap, pos.expiry, pos.strike, pos.type);
      if (mk?.fut != null && today <= pos.expiry) pos.lastFut = mk.fut;
      if (mk?.ltp != null) { pos.mark = mk.ltp; pos.markAt = now; pos.worst = Math.max(pos.worst ?? pos.prem, mk.ltp); }
    }
    let exit = null;
    if (today > pos.expiry) {
      const p = intrinsic(pos.type, pos.strike, pos.lastFut);
      exit = { kind: "EXPIRED", px: p };
    } else if (f && pos.markAt === now) {
      if (pos.mark <= pos.target) exit = { kind: "TARGET", px: pos.mark };
      else if (pos.stop != null && pos.mark >= pos.stop) exit = { kind: "STOP", px: pos.mark };
    }
    if (exit) {
      const pnl = (pos.prem - exit.px) * pos.lotUnits;
      const closed = { ...pos, exitKind: exit.kind, exitPx: exit.px, exitAt: now, pnl, ret: (pnl / pos.margin) * 100, days: (now - pos.at) / DAY };
      events.push({ kind: exit.kind, pos: closed });
      next.history = [...next.history, closed].slice(-100);
      next.open = null;
      closedNow = true;
    } else next.open = pos;
  }

  if (!next.open && !closedNow) {
    const pool = [];
    for (const [id, f] of fresh) {
      const rule = presets.rules[id];
      if (!rule) continue;
      for (const c of f.cands) {
        if (next.sold[`${id}|${c.key}`] || !(c.margin > 0) || !(c.prem > 0) || !passes(rule, c)) continue;
        pool.push({ ...c, symbol: f.symbol });
      }
    }
    // Best promised return per year across commodities; ties by CONV.
    pool.sort((a, b) => b.yr - a.yr || b.conv - a.conv);
    const c = pool[0];
    if (c) {
      const rule = presets.rules[c.metal];
      const open = {
        metal: c.metal, emoji: c.emoji, symbol: c.symbol, expiry: c.exp, strike: c.strike, type: c.type,
        prem: c.prem, credit: c.credit, margin: c.margin, lotUnits: c.lotUnits, rom: c.rom, yr: c.yr,
        pop: c.pop, conv: c.conv, dte: c.dte, fut: c.fut, cushPct: c.cushPct, sigma: c.sigma, gate: c.gate, score: c.score,
        target: c.prem * (rule.exit.tp ?? 0.5), stop: rule.exit.stop ? c.prem * rule.exit.stop : null,
        at: now, mark: c.prem, markAt: now, worst: c.prem, lastFut: c.fut,
      };
      next.open = open;
      next.sold[`${c.metal}|${c.key}`] = c.exp;
      const also = [];
      const seen = new Set([c.metal]);
      for (const o of pool.slice(1)) { if (seen.has(o.metal)) continue; seen.add(o.metal); also.push(o); if (also.length >= 3) break; }
      events.push({ kind: "SELL", pos: open, rule, also });
    }
  }
  return { trade: next, events };
}

// --- messages -----------------------------------------------------------------

const head = (icon, title, when) => `<b>${BRAND} · ${icon} ${title}</b>${when ? ` · ${when}` : ""}`;
const contract = (p) => `<b>${p.emoji} ${esc(p.symbol ?? METALS[p.metal].feedSymbol)} · ${dm(p.expiry)} · ${p.strike.toLocaleString("en-IN")} ${p.type}</b>`;

export function sellCard({ pos: p, rule, also }, { when } = {}) {
  const lot = p.lotUnits;
  const lossAtStop = p.stop != null ? (p.prem - p.stop) * lot : null;
  const gainAtTarget = (p.prem - p.target) * lot;
  // Plain labels inside <pre>: an emoji is two columns wide on some phones
  // and one on others, which breaks the alignment.
  const rows = [
    `Sell at ${pad(px(p.prem), 8)}  ${inr(p.credit)}/lot`,
    p.stop != null ? `Stop    ${pad(px(p.stop), 8)}  ${inr(lossAtStop)}/lot` : `Stop        none (crude rule)`,
    `Target  ${pad(px(p.target), 8)}  ${sinr(gainAtTarget)}/lot`,
    `Margin ${inr(p.margin)} · ROM ${p.rom.toFixed(1)}%`,
    `POP ${Math.round(p.pop * 100)}% · CONV ${p.conv} · ${p.dte} days`,
    `Cushion ${p.cushPct.toFixed(1)}% ${p.type === "CE" ? "above" : "below"} fut ${px(p.fut)}`,
  ];
  const lines = [
    head("🎯", "SELL", when),
    contract(p),
    `<pre>${rows.join("\n")}</pre>`,
    `<b>Why:</b> ${esc(METALS[p.metal].label)} rule — ${esc(rule.sentence)}. Backtest: ${spct(rule.oosPerMonth)} a month out of sample (± ${rule.oosSE.toFixed(1)}), walk-forward ${spct(rule.wfPerMonth)}, ${rule.positive} finished expiries positive, worst trade ${spct(rule.worstTrade, 0)} of margin. Confidence ${esc(rule.confidence)}.`,
    `<b>Picked:</b> best return per year (${Math.round(p.yr)}%/yr) of every commodity's qualifying strikes.${also.length ? ` Next best: ${also.map((o) => `${o.emoji} ${o.strike} ${o.type} ${dm(o.exp)} (${o.rom.toFixed(1)}%)`).join(" · ")}.` : ""}`,
    `<b>Now:</b> gate ${GATE_TEXT[p.gate]}${p.gate !== "none" ? " (ignored: respecting it lowered returns in the backtest)" : ""} · direction ${dirLabel(p.score)}.`,
    p.stop != null
      ? `⚠️ <i>Place a real stop-loss order at ${px(p.stop)} with your broker. This bot checks every ~10 minutes and can miss a gap.</i>`
      : `⚠️ <i>No stop on crude (a stop made it worse in the backtest); its worst trade lost ${Math.abs(rule.worstTrade).toFixed(0)}% of margin.</i>`,
  ];
  return lines.join("\n");
}

const EXIT = {
  TARGET: ["✅", "TARGET HIT", "buy back now"],
  STOP: ["🛑", "STOP HIT", "buy back now"],
  EXPIRED: ["⌛", "EXPIRED", "settled at expiry"],
};
export function exitCard({ kind, pos: p }, { when } = {}) {
  const [icon, title, what] = EXIT[kind];
  const rows = [
    `${(kind === "EXPIRED" ? "Settled" : "Buy back").padEnd(9)} ${kind === "EXPIRED" ? "" : "~"}${px(p.exitPx)} (sold ${px(p.prem)})`,
    `${"P&L".padEnd(9)} ${sinr(p.pnl)}/lot · ${spct(p.ret)}`,
    `${"Held".padEnd(9)} ${p.days.toFixed(1)} days`,
  ];
  return [
    head(icon, title, when),
    contract(p),
    `<pre>${rows.join("\n")}</pre>`,
    `<i>${kind === "EXPIRED" ? (p.exitPx > 0 ? `Expired in the money against future ${px(p.lastFut)}.` : "Expired worthless — the full premium kept.") : `The bot saw ${px(p.exitPx)} on its last snapshot; ${what}.`} The next qualifying strike comes with the next run.</i>`,
  ].join("\n");
}

/** One message per run with every event (an exit and a sale never share a run). */
export function formatTradeMessages(events, { when, intro = false } = {}) {
  if (!events.length && !intro) return [];
  const parts = [];
  if (intro) parts.push([
    `<b>${BRAND} · 🎯 Trade alerts on</b>`,
    "The CONV-60 watch list is retired. From now on this chat gets one position at a time from the recommended presets: a 🎯 SELL card with its stop and target, then ✅ TARGET, 🛑 STOP or ⌛ EXPIRED when it closes, and the next sale after that.",
    `<i>Rules: research/presets.json · evidence: the Sell Backtest Ledger</i>`,
  ].join("\n"));
  for (const e of events) parts.push(e.kind === "SELL" ? sellCard(e, { when }) : exitCard(e, { when }));
  parts.push(`<a href="${SCREENER_URL}">Open screener</a> · <a href="${LEDGER_URL}">Backtest</a>`);
  return [parts.join("\n\n")];
}

/** Record since the switch: closed trades, P&L per lot, return on margin. */
export function record(trade) {
  const h = trade.history;
  const won = h.filter((t) => t.pnl > 0).length;
  return { n: h.length, won, pnl: h.reduce((a, t) => a + t.pnl, 0), ret: h.reduce((a, t) => a + t.ret, 0) };
}

/** End-of-day lines for trade mode (the caller adds the runs line and warnings). */
export function tradeEodLines(trade, session) {
  const lines = [];
  const today = (trade.history ?? []).filter((t) => istDate(t.exitAt) === session);
  const sold = trade.open && istDate(trade.open.at) === session ? 1 : 0;
  lines.push(`Today: ${sold + today.filter((t) => istDate(t.at) === session).length} sold, ${today.length} closed${today.length ? ` (${today.map((t) => `${EXIT[t.exitKind][0]} ${sinr(t.pnl)}`).join(", ")})` : ""}`);
  const p = trade.open;
  if (p) {
    const pnl = (p.prem - p.mark) * p.lotUnits;
    lines.push(`Open: ${p.emoji} ${esc(p.symbol ?? "")} ${dm(p.expiry)} ${p.strike.toLocaleString("en-IN")} ${p.type}, sold ${px(p.prem)} on ${dm(istDate(p.at))}`);
    lines.push(`  now ${px(p.mark)} (${sinr(pnl)}/lot) · stop ${p.stop != null ? px(p.stop) : "none"} · target ${px(p.target)}`);
  } else lines.push("Open: nothing — the next qualifying strike will be sold on the next fresh run.");
  const r = record(trade);
  if (r.n) lines.push(`Record since ${dm(trade.since)}: ${r.n} closed, ${r.won} won · ${sinr(r.pnl)} per lot · ${spct(r.ret)} of margin`);
  return lines;
}

/** Invented sample for `--mock` (labelled MOCK by the caller). */
export function mockTradeEvents(now = Date.now()) {
  const rule = { sentence: "any CONV, 10+ days to expiry, puts or calls; take profit at 50%, stop at 1.5× the premium", confidence: "low", oosPerMonth: 5.64, oosSE: 2.52, wfPerMonth: 2.3, worstTrade: -18.8, positive: "5/5", exit: { tp: 0.5, stop: 1.5 } };
  const p = { metal: "silver", emoji: METALS.silver.emoji, symbol: "SILVERM", expiry: "2027-01-25", strike: 161000, type: "CE", prem: 2149, credit: 10745, margin: 97267, lotUnits: 5, rom: 11.05, yr: 168, pop: 0.76, conv: 11, dte: 24, fut: 151980, cushPct: 5.9, sigma: 0.66, gate: "none", score: 0.4, target: 1074.5, stop: 3223.5, at: now - 4.2 * DAY };
  const closed = { ...p, exitKind: "TARGET", exitPx: 1060, exitAt: now, pnl: (2149 - 1060) * 5, ret: ((2149 - 1060) * 5 / 97267) * 100, days: 4.2 };
  return [
    { kind: "TARGET", pos: { ...closed, strike: 135000, type: "PE", prem: 945, exitPx: 470, pnl: (945 - 470) * 5, ret: ((945 - 470) * 5 / 97267) * 100 } },
    { kind: "SELL", pos: p, rule, also: [{ emoji: METALS.gold.emoji, strike: 120000, type: "PE", exp: "2027-01-29", rom: 10.2 }] },
  ];
}
