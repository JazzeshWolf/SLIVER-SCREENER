// Sell Backtest Ledger — step 3 of 3: build the page.
//
//   node scripts/ledger-page.mjs [--out .ledger]
//
// Reads .ledger/{dataset,alerts,research}.json and scripts/ledger/template.html
// and writes .ledger/sell-ledger.html, a single self-contained page (the data
// is embedded as JSON). Publish that file as the ledger artifact.
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve, relative } from "node:path";
import { BARS, alertRows, ledgerRows } from "./ledger/rows.mjs";

const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT = resolve(arg("out", ".ledger"));
const HERE = new URL(".", import.meta.url).pathname;
const read = (f) => JSON.parse(readFileSync(join(OUT, f), "utf8"));
const ds = read("dataset.json");
const al = read("alerts.json");
const R = read("research.json");

const f1 = (x) => (x == null || !Number.isFinite(x) ? "–" : x.toFixed(1));
const sp = (x, d = 1) => (x == null || !Number.isFinite(x) ? "–" : `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(d)}%`);
const NAME = { silver: "silver", gold: "gold", copper: "copper", crude: "crude" };
const ids = Object.keys(R.metals);
const rec = (id) => R.metals[id].rec;
const list = (xs) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

// ---------------------------------------------------------------- findings (from the numbers)
const stopped = ids.filter((id) => rec(id)?.edge && rec(id).needsStopRule);
const plain = ids.filter((id) => rec(id)?.edge && !rec(id).needsStopRule);
const none = ids.filter((id) => !rec(id)?.edge);
const reg = (id, rid) => rec(id).regimes.find((g) => g.id === rid);
const findings = [];
if (stopped.length) {
  findings.push(`<b>Take profit at 50% on its own does not protect.</b> On ${list(stopped.map((id) => NAME[id]))} the best rule with only the 50% take-profit lost money out of sample (${list(stopped.map((id) => `${NAME[id]} ${sp(reg(id, "tp50").oosPerMonth)}`))} a month), because a trade that never decays to half is simply held, and November's put losses reached ${list(stopped.map((id) => sp(rec(id).exits.find((e) => e.label === "Take profit 50%").worstTrade, 0)))} of margin. A take-profit is not a stop.`);
  findings.push(`<b>A stop on top of the 50% take-profit is what made ${list(stopped.map((id) => NAME[id]))} positive</b> on every finished held-out expiry: ${list(stopped.map((id) => `${NAME[id]} ${sp(rec(id).oos.perMonth)} a month (stop ${rec(id).rule.exit.stop}×, worst trade ${sp(rec(id).est.worstTrade, 0)})`))}. Walk-forward, which only ever learns from the past, says less: ${list(stopped.map((id) => `${NAME[id]} ${sp(rec(id).wfPerMonth)}`))}. Plan on the lower figures. A 1.5× stop gets hit a lot (win rate falls to about two in three) but keeps every loss to roughly a fifth of margin or less.`);
}
if (plain.length) findings.push(`<b>${list(plain.map((id) => NAME[id][0].toUpperCase() + NAME[id].slice(1)))} works with the plain 50% take-profit</b>: ${list(plain.map((id) => `${sp(rec(id).oos.perMonth)} a month out of sample, worst trade ${sp(rec(id).est.worstTrade, 0)}, ${rec(id).confidence} confidence`))}. Its premiums are thin against margin, so the return is modest; a stop did not improve it out of sample.`);
if (none.length) findings.push(`<b>No edge found for ${list(none.map((id) => NAME[id]))}</b>: no rule, with or without a stop, held up on the held-out expiries. Don't trade it on this screen.`);
const convFloor = ids.filter((id) => rec(id)?.edge).map((id) => { const sw = rec(id).sweeps.conv; return { id, any: sw[0].perMonth, best: sw.reduce((a, b) => (b.perMonth > a.perMonth ? b : a)), at70: sw.find((x) => x.label === "70+")?.perMonth }; });
findings.push(`<b>A higher CONV floor did not help.</b> On the Sell tab's own list (top 8 per side), selling at any CONV scored ${convFloor.every((c) => c.best.label === "any") ? "best on every commodity" : "about as well as any floor"}; raising the floor to 70+ cut the return (${list(convFloor.map((c) => `${NAME[c.id]} ${sp(c.any)} → ${sp(c.at70)}`))} a month). The list itself is the filter that matters; the CONV number inside it did not separate winners from losers once the exit was right.`);
const gate = ids.filter((id) => rec(id)?.edge).map((id) => { const g = rec(id).sweeps.gate; return { id, ign: g.find((x) => x.label === "ignored")?.perMonth, resp: g.find((x) => x.label === "respected")?.perMonth, blk: R.metals[id].gate?.blocked, opn: R.metals[id].gate?.open }; });
findings.push(`<b>The VRP and event gates did not help.</b> Respecting them lowered the return on ${gate.filter((g) => g.resp < g.ign).length} of ${gate.length} commodities (${list(gate.map((g) => `${NAME[g.id]} ${sp(g.ign)} ignored vs ${sp(g.resp)} respected`))}). Trades taken while a gate was blocking averaged ${list(gate.map((g) => `${NAME[g.id]} ${sp(g.blk?.avg, 2)} (n ${g.blk?.n})`))} per trade, against ${list(gate.map((g) => `${sp(g.opn?.avg, 2)}`))} while open. As you said, on commodities a gate is almost always up; it is not a useful brake here.`);
const side = ids.filter((id) => rec(id)?.edge).map((id) => { const s = rec(id).sweeps.side; const g = (l) => s.find((x) => x.label === l)?.perMonth; return { id, puts: g("puts"), calls: g("calls"), trend: g("trend"), both: g("both") }; });
findings.push(`<b>Puts or calls is the market's direction, not an edge.</b> Every metal and crude fell from August to December, so calls-only scored highest (${list(side.map((s) => `${NAME[s.id]} ${sp(s.calls)}`))}) and puts-only lost (${list(side.map((s) => `${NAME[s.id]} ${sp(s.puts)}`))}). A search inside one falling market cannot tell skill from direction, so fixed-side rules were left out and every rule sells both sides. Selling only the side the direction score favours scored ${list(side.map((s) => `${NAME[s.id]} ${sp(s.trend)}`))} against ${list(side.map((s) => sp(s.both)))} for both: close, and it would matter more in a rally.`);
const pathRange = ids.filter((id) => rec(id)?.edge).map((id) => `${NAME[id]} ${sp(rec(id).inSample.pmMin)} to ${sp(rec(id).inSample.pmMax)}`);
findings.push(`<b>One position at a time is a draw on the sequence.</b> The same rule started on six dates 2.5 days apart made ${list(pathRange)} a month. That is why rules were scored on every qualifying entry, not on one path.`);
{
  const cnt = {}; for (const t of R.combined.trades) cnt[t.metal] = (cnt[t.metal] ?? 0) + 1;
  const n = R.combined.trades.length;
  findings.push(`<b>"All recommended" is mostly ${NAME[R.combined.order[0]] ?? "–"}.</b> With one position across all four, the commodity with the better out-of-sample record goes first when two qualify together, and ${NAME[R.combined.order[0]] ?? "–"} almost always has a qualifying strike: ${list(Object.entries(cnt).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} ${NAME[k]}`))} of ${n} trades, ${R.combined.skipped.length} qualifying sales elsewhere skipped. In practice it is a ${NAME[R.combined.order[0]]} rule with the others as a fallback.`);
}
findings.push(`<b>Why out of sample can equal in sample.</b> Where every held-out expiry picked the same rule (${list(ids.filter((id) => rec(id)?.stability && rec(id).stability.split("/")[0] === rec(id).stability.split("/")[1]).map((id) => NAME[id]))}), the held-out entries are all the entries, so both figures coincide. That stability is itself the evidence: the rule did not change when any one expiry was removed. Walk-forward is the stricter number.`);
findings.push(`<b>7–8% a month is still not supported.</b> About ${f1(Math.min(...ids.filter((id) => rec(id)?.edge).map((id) => rec(id).wfPerMonth)))}–${f1(Math.max(...ids.filter((id) => rec(id)?.edge).map((id) => rec(id).oos.perMonth)))}% a month per lot, with a stop, is what survived. Four or five monthly expiries per metal is a small sample, and every one of them sits in one falling market.`);

const changes = [
  `<b>Data</b> now runs to ${R.asOfDay} (was 10 Dec), and every figure uses the broker's flat margin, which roughly halved far strikes' return on margin.`,
  `<b>Exit</b>: the owner's default, take profit at 50%, is fixed; stops were searched only as an addition to it. On 10 Dec copper's rule was "hold to expiry, stop 2×" and silver's "take profit 50%, stop 3×, trend side".`,
  `<b>Scoring</b>: rules are scored on every qualifying entry (expected one-position return), not on one simulated path; validation is leave-one-expiry-out plus walk-forward by month (was leave-one-month-out); fixed puts-only / calls-only rules are excluded because the whole sample is a falling market.`,
  `<b>Gold</b> was "avoid" on 10 Dec. With a 1.5× stop it is now positive on every held-out expiry (${sp(rec("gold")?.oos.perMonth)} a month out of sample, walk-forward ${sp(rec("gold")?.wfPerMonth)}): the stop is what bounds its November.`,
  `<b>CONV floors</b> (50+ for copper and silver on 10 Dec) no longer win; the stop does the work a high CONV was trying to do.`,
  `<b>Reproducible</b>: the generator is now in the repo (<code>scripts/ledger-build.mjs</code>, <code>ledger-research.mjs</code>, <code>ledger-page.mjs</code>); its rebuild reproduced all 5,593 entries of the previous ledger exactly.`,
];

const labnote = `For each commodity, ${R.grid.conv.length * R.grid.dte.length * R.grid.cush.length * R.grid.gate.length * R.grid.side.length} rules (CONV floor, days to expiry, cushion, gate, side) were scored on every entry a one-position trader could have made, with the exit fixed at take profit 50% and, separately, with a stop added. Each was then judged on expiries it had not seen. The charts show why each rule was chosen; grey bars failed the sample-size guardrails or had too few trades. Figures are % of the broker's margin per lot, no costs.`;

// ---------------------------------------------------------------- page data
const metals = {};
for (const [id, M] of Object.entries(ds.metals)) metals[id] = { symbol: M.symbol, lotUnits: M.lotUnits, snaps: M.snaps.length };
const research = { asOfT: R.asOfT, asOfDay: R.asOfDay, combined: R.combined, metals: {} };
for (const id of ids) {
  const m = R.metals[id];
  const { trades, equity, ...r } = m.rec ?? {};
  research.metals[id] = { name: m.name, months: m.months, firstT: m.firstT, lastT: m.lastT, finished: m.finished, expiries: m.expiries, factors: m.factorsRule, factorsExit: m.factorsExit, families: m.families, chosenFamily: m.chosenFamily, gate: m.gate, now: m.now, rec: m.rec ? r : null };
}
const D = {
  meta: { firstT: ds.meta.firstT, lastT: ds.meta.lastT, asOfDay: R.asOfDay, metals, bars: BARS },
  rows: ledgerRows(ds), alerts: alertRows(ds, al.alerts), alertRules: al.rules,
  research, findings, changes, labnote, mdPath: `research/presets-${R.asOfDay}.md`,
};
const json = JSON.stringify(D).replace(/</g, "\\u003c");
const html = readFileSync(join(HERE, "ledger", "template.html"), "utf8").replace("__DATA__", () => json);
writeFileSync(join(OUT, "sell-ledger.html"), html);
console.error(`wrote ${relative(process.cwd(), join(OUT, "sell-ledger.html"))}: ${(html.length / 1e6).toFixed(2)} MB, ${D.rows.length} listed strikes, ${D.alerts.length} alerted`);
