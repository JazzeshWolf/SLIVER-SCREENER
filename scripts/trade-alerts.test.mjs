import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { METALS, METAL_IDS } from "../src/lib/metals.mjs";
import { run } from "./alerts.mjs";
import {
  emptyTrade, exitCard, formatTradeMessages, loadPresets, markFromSnap, mockTradeEvents, px, record, sellCard, stepTrade, tradeEodLines,
} from "./trade-alerts.mjs";

const DAY = 86400e3;
const rule = (exit = { tp: 0.5, stop: 1.5 }) => ({
  convMin: 0, dteMin: 10, dteMax: 999, cushMin: null, gate: "any", side: "both", exit,
  sentence: "any CONV, 10+ days to expiry", confidence: "low", oosPerMonth: 5, oosSE: 2, wfPerMonth: 2, worstTrade: -15, positive: "5/5",
});
const PRESETS = { rules: { silver: rule(), gold: rule(), crude: rule({ tp: 0.5 }) } };

/** A candidate as candidatesFromView builds it. */
const cand = (metal, o = {}) => {
  const c = { metal, emoji: METALS[metal].emoji, exp: "2027-01-25", slot: 0, dte: 20, fut: 150000, strike: 130000, type: "PE",
    conv: 80, prem: 500, credit: 2500, margin: 100000, pop: 0.95, sigma: 1.3, tab: 0, lotUnits: 5, gate: "none", score: 0, ...o };
  c.key = `${c.exp}|${c.strike}|${c.type}`;
  c.rom = (c.credit / c.margin) * 100;
  c.yr = (c.rom * 365) / c.dte;
  c.cushPct = ((c.type === "CE" ? c.strike - c.fut : c.fut - c.strike) / c.fut) * 100;
  return c;
};
/** A snapshot whose chain quotes one strike. */
const snapAt = (exp, strike, type, ltp, fut = 150000) => ({ expiries: [{ optionExpiry: exp, fut, chain: [{ strike, type, ltp }] }] });
const fresh = (entries) => new Map(entries.map(([id, cands, snap = null]) => [id, { cands, snap, symbol: METALS[id].feedSymbol }]));
const T0 = Date.parse("2027-01-04T05:00:00Z");

describe("stepTrade", () => {
  it("sells the best return per year across commodities, with stop and target from that commodity's rule", () => {
    const s = cand("silver", { credit: 2500 }); // 2.5% ROM over 20 days
    const g = cand("gold", { exp: "2027-01-29", strike: 120000, prem: 1000, credit: 10000, margin: 110000, dte: 25, lotUnits: 10 }); // 9.1%
    const { trade, events } = stepTrade(emptyTrade("2027-01-04"), { fresh: fresh([["silver", [s]], ["gold", [g]]]), presets: PRESETS, today: "2027-01-04", now: T0 });
    expect(events.map((e) => e.kind)).toEqual(["SELL"]);
    expect(trade.open).toMatchObject({ metal: "gold", strike: 120000, prem: 1000, target: 500, stop: 1500 });
    expect(events[0].also.map((o) => o.metal)).toEqual(["silver"]);
    expect(trade.sold).toEqual({ "gold|2027-01-29|120000|PE": "2027-01-29" });
  });

  it("sells nothing a rule rejects, and nothing for a commodity without a rule", () => {
    const short = cand("silver", { dte: 9 }); // under the 10-day minimum
    const copper = cand("copper", { dte: 20 }); // copper has no rule in these presets
    const { trade, events } = stepTrade(emptyTrade("2027-01-04"), { fresh: fresh([["silver", [short]], ["copper", [copper]]]), presets: PRESETS, today: "2027-01-04", now: T0 });
    expect(events).toEqual([]);
    expect(trade.open).toBeNull();
  });

  it("holds one position at a time and follows it to its target", () => {
    let { trade } = stepTrade(emptyTrade("2027-01-04"), { fresh: fresh([["silver", [cand("silver")]]]), presets: PRESETS, today: "2027-01-04", now: T0 });
    const other = cand("silver", { strike: 125000, credit: 5000, prem: 1000 }); // better, but a position is open
    let r = stepTrade(trade, { fresh: fresh([["silver", [other], snapAt("2027-01-25", 130000, "PE", 400)]]), presets: PRESETS, today: "2027-01-05", now: T0 + DAY });
    expect(r.events).toEqual([]);
    expect(r.trade.open).toMatchObject({ strike: 130000, mark: 400 });
    r = stepTrade(r.trade, { fresh: fresh([["silver", [other], snapAt("2027-01-25", 130000, "PE", 240)]]), presets: PRESETS, today: "2027-01-06", now: T0 + 2 * DAY });
    expect(r.events.map((e) => e.kind)).toEqual(["TARGET"]); // and no new sale in the same run
    expect(r.trade.open).toBeNull();
    expect(r.trade.history[0]).toMatchObject({ exitKind: "TARGET", exitPx: 240, pnl: (500 - 240) * 5 });
    expect(r.trade.history[0].ret).toBeCloseTo(1.3, 5);
    // The next run sells again, but never the same strike twice on one expiry.
    const again = stepTrade(r.trade, { fresh: fresh([["silver", [cand("silver"), other]]]), presets: PRESETS, today: "2027-01-06", now: T0 + 2 * DAY + 600e3 });
    expect(again.trade.open).toMatchObject({ strike: 125000 });
  });

  it("stops out at the rule's multiple, at the price the snapshot saw (a gap fills beyond the stop)", () => {
    const { trade } = stepTrade(emptyTrade("2027-01-04"), { fresh: fresh([["silver", [cand("silver")]]]), presets: PRESETS, today: "2027-01-04", now: T0 });
    const r = stepTrade(trade, { fresh: fresh([["silver", [], snapAt("2027-01-25", 130000, "PE", 900)]]), presets: PRESETS, today: "2027-01-05", now: T0 + DAY });
    expect(r.events[0]).toMatchObject({ kind: "STOP", pos: { exitPx: 900, pnl: (500 - 900) * 5 } });
  });

  it("does nothing to a position while its commodity is held (no fresh data)", () => {
    const { trade } = stepTrade(emptyTrade("2027-01-04"), { fresh: fresh([["silver", [cand("silver")]]]), presets: PRESETS, today: "2027-01-04", now: T0 });
    const r = stepTrade(trade, { fresh: fresh([["gold", [cand("gold")]]]), presets: PRESETS, today: "2027-01-05", now: T0 + DAY });
    expect(r.events).toEqual([]);
    expect(r.trade.open).toMatchObject({ metal: "silver", mark: 500 });
  });

  it("settles at expiry against the last future seen, and crude has no stop", () => {
    const c = cand("crude", { exp: "2027-01-15", strike: 8500, type: "CE", fut: 7600, prem: 70, credit: 700, margin: 26000, dte: 11, lotUnits: 10 });
    let { trade } = stepTrade(emptyTrade("2027-01-04"), { fresh: fresh([["crude", [c]]]), presets: PRESETS, today: "2027-01-04", now: T0 });
    expect(trade.open.stop).toBeNull();
    // A huge rally doesn't stop it out: crude's rule has no stop.
    let r = stepTrade(trade, { fresh: fresh([["crude", [], snapAt("2027-01-15", 8500, "CE", 300, 8600)]]), presets: PRESETS, today: "2027-01-14", now: T0 + 10 * DAY });
    expect(r.events).toEqual([]);
    r = stepTrade(r.trade, { fresh: fresh([]), presets: PRESETS, today: "2027-01-16", now: T0 + 12 * DAY });
    expect(r.events[0]).toMatchObject({ kind: "EXPIRED", pos: { exitPx: 100, pnl: (70 - 100) * 10 } });
  });

  it("forgets sold strikes once their expiry has passed", () => {
    const t = { ...emptyTrade("2027-01-01"), sold: { "silver|2026-12-28|130000|PE": "2026-12-28", "gold|2027-01-29|1|PE": "2027-01-29" } };
    expect(stepTrade(t, { fresh: fresh([]), presets: PRESETS, today: "2027-01-04", now: T0 }).trade.sold).toEqual({ "gold|2027-01-29|1|PE": "2027-01-29" });
  });
});

describe("trade cards", () => {
  it("prices like MCX quotes them", () => {
    expect([px(2149), px(1152), px(564.5), px(85.4), px(7.11)]).toEqual(["2,149", "1,152", "564.5", "85.40", "7.11"]);
  });

  it("SELL card: stop, target, margin, ROM, POP, why, and the real-stop warning", () => {
    const [exit, sell] = mockTradeEvents(T0);
    const text = sellCard(sell, { when: "11:30" });
    expect(text).toContain("<b>⚖️ MCX · 🎯 SELL</b> · 11:30");
    expect(text).toContain("SILVERM · 25 Jan · 1,61,000 CE");
    expect(text).toContain("Sell at    2,149  ₹10,745/lot");
    expect(text).toContain("Stop       3,224  −₹5,373/lot");
    expect(text).toContain("Target     1,075  +₹5,373/lot");
    expect(text).toContain("Margin ₹97,267 · ROM 11.1%");
    expect(text).toContain("POP 76% · CONV 11 · 24 days");
    expect(text).toMatch(/Why:<\/b> Silver rule — any CONV/);
    expect(text).toContain("Place a real stop-loss order at 3,224");
    // Rows inside <pre> stay phone-width.
    for (const row of text.split("<pre>")[1].split("</pre>")[0].split("\n")) expect([...row].length).toBeLessThanOrEqual(36);
    expect(exitCard(exit)).toContain("✅ TARGET HIT");
  });

  it("one message per run, with the switch-over notice the first time", () => {
    const msgs = formatTradeMessages(mockTradeEvents(T0), { when: "11:30", intro: true });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatch(/^<b>⚖️ MCX · 🎯 Trade alerts on<\/b>/);
    expect(msgs[0].indexOf("TARGET HIT")).toBeLessThan(msgs[0].indexOf("· 🎯 SELL</b>"));
    expect(formatTradeMessages([])).toEqual([]);
  });

  it("end-of-day lines: today, the open position, the record", () => {
    const [exit, sell] = mockTradeEvents(T0);
    const trade = { ...emptyTrade("2027-01-01"), open: { ...sell.pos, mark: 1980 }, history: [exit.pos] };
    const lines = tradeEodLines(trade, "2027-01-04");
    expect(lines[1]).toContain("Open: 🥈 SILVERM 25 Jan 1,61,000 CE, sold 2,149");
    expect(lines[2]).toContain("now 1,980 (+₹845/lot) · stop 3,224 · target 1,075");
    expect(lines[3]).toMatch(/^Record since 1 Jan: 1 closed, 1 won/);
    expect(record(trade).n).toBe(1);
  });
});

describe("presets file", () => {
  it("the committed rules load and every rule has an exit", () => {
    const p = loadPresets();
    expect(p.pick).toBe("yr");
    for (const r of Object.values(p.rules)) expect(r.exit.tp).toBe(0.5);
  });
});

describe("run in trade mode", () => {
  const IN_SESSION = "2026-09-24T08:40:00Z"; // Thu 14:10 IST
  function setup(lastLiveAt = IN_SESSION) {
    const root = mkdtempSync(join(tmpdir(), "trade-alerts-test-"));
    for (const id of METAL_IDS) {
      const file = existsSync(`public/data/${id}.json`) ? id : "copper";
      const s = JSON.parse(readFileSync(`public/data/${file}.json`, "utf8"));
      s.mcx = { ...s.mcx, symbol: METALS[id].feedSymbol };
      s.stale = false;
      s.feed = { ...(s.feed ?? {}), chainOk: true, lastLiveAt };
      writeFileSync(join(root, `${id}.json`), JSON.stringify(s));
    }
    return { dataDir: root, stateDir: join(root, "state"), root };
  }
  // Loose rules so the live snapshot always has a qualifying strike.
  const presets = { rules: Object.fromEntries(METAL_IDS.map((id) => [id, rule()])) };
  const go = (dirs, now, send) => run({ ...dirs, now: new Date(now), threshold: 60, send, log: () => {}, mode: "trade", presets });

  it("switches over with one SELL, records the position, and stays quiet on a snapshot already seen", async () => {
    const dirs = setup();
    mkdirSync(dirs.stateDir, { recursive: true });
    // An existing watch-mode state: its tracked list is simply no longer followed.
    writeFileSync(join(dirs.stateDir, "metals.json"), JSON.stringify({ version: 1, tracked: { x: {} }, metals: {} }));
    const sent = [];
    await go(dirs, "2026-09-24T08:41:00Z", async (m) => sent.push(m));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Trade alerts on");
    expect(sent[0]).toContain("🎯 SELL");
    const state = JSON.parse(readFileSync(join(dirs.stateDir, "metals.json"), "utf8"));
    expect(state.trade.open).toBeTruthy();
    expect(Object.keys(state.trade.sold)).toHaveLength(1);
    await go(dirs, "2026-09-24T08:51:00Z", async (m) => sent.push(m));
    expect(sent).toHaveLength(1);
    // The last run before the close sends the trade heartbeat.
    await go(dirs, "2026-09-24T17:51:00Z", async (m) => sent.push(m));
    expect(sent[1]).toMatch(/^✓ <b>⚖️ MCX trade alerts · end of day 24 Sep/);
    expect(sent[1]).toContain("Open: ");
    rmSync(dirs.root, { recursive: true, force: true });
  });

  it("writes no state when Telegram refuses, so the next run re-sends", async () => {
    const dirs = setup();
    await expect(go(dirs, "2026-09-24T08:41:00Z", async () => { throw new Error("Telegram rejected the message: 500"); })).rejects.toThrow(/rejected/);
    expect(existsSync(join(dirs.stateDir, "metals.json"))).toBe(false);
    rmSync(dirs.root, { recursive: true, force: true });
  });
});

describe("markFromSnap", () => {
  it("reads one strike's last price and the future from the snapshot's chains", () => {
    expect(markFromSnap(snapAt("2027-01-25", 130000, "PE", 410, 151000), "2027-01-25", 130000, "PE")).toEqual({ ltp: 410, fut: 151000 });
    expect(markFromSnap(snapAt("2027-01-25", 130000, "PE", 410), "2027-02-19", 130000, "PE")).toBeNull();
  });
});
