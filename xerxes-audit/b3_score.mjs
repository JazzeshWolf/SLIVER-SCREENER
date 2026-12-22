// Replays the LIVE scorer (scripts/analytics.mjs of the xerxes repo, imported untouched) over the
// NSE files. usage: node b3_score.mjs <analytics.mjs> <scratch> <shard> <nshards>
import fs from 'node:fs'; import path from 'node:path'; import readline from 'node:readline'; import { pathToFileURL } from 'node:url';
const [an, S, sh, ns] = process.argv.slice(2); const A = await import(pathToFileURL(path.resolve(an)).href);
const vix = JSON.parse(fs.readFileSync(S + '/vix.json')); const vd = vix.map(x => x[0]), vc = vix.map(x => x[1]);
const files = fs.readdirSync(S + '/sym').filter(f => f.endsWith('.jsonl')).sort().filter((_, i) => i % +ns === +sh);
fs.mkdirSync(S + '/scored', { recursive: true });
for (const f of files) {
  const rl = readline.createInterface({ input: fs.createReadStream(S + '/sym/' + f) }); let H = null, ivh = []; const out = [];
  for await (const line of rl) {
    const j = JSON.parse(line); if (!H) { H = j; continue; }
    const [d, i, fut, E] = j; const isx = H.idx, spot = H.raw[i], f0 = H.cf[i];
    // bars known on the day: only past corporate actions applied (prices restated to today's basis)
    const lo = Math.max(0, i - (isx ? 270 : 180) + 1), bars = []; for (let q = lo; q <= i; q++) { const b = H.bars[q]; bars.push({ o: b[0] / f0, h: b[1] / f0, l: b[2] / f0, c: b[3] / f0 }); }
    const closes = bars.map(b => b.c), prev = closes.length > 1 ? closes[closes.length - 2] : null;
    let v = vd.length; { let a = 0, b = vd.length; while (a < b) { const m = (a + b) >> 1; if (vd[m] <= d) a = m + 1; else b = m; } v = a; } const vh = vc.slice(Math.max(0, v - 60), v);
    const gap = A.gapProfile(bars, 60), B = [];
    for (const [e, dte, lot, rows] of E) {
      const t = Math.max(dte / 365, 0.25 / 365);
      const chain = rows.map(r => ({ strike: r[0], type: r[1], ltp: r[2], volume: r[3], oi: r[4], prevOi: r[5], bid: null, ask: null, delta: null, iv: r[2] > 0 && r[3] > 0 ? A.impliedVol(r[2], spot, r[0], t, r[1]) : null }));
      const pcr = A.pcr(chain), atmIv = A.atmIv(chain, spot, t), str = A.straddlePrice(chain, spot), em = str ?? (atmIv != null ? spot * atmIv * Math.sqrt(t) : null);
      const fc = A.forecastVol(bars, dte, isx ? { inflateGaps: false } : {});
      B.push({ e, dte, lot, t, chain, atmIv, em, sf: fc?.sigma ?? null, pcr: pcr.oi, mp: A.maxPain(chain), fl: A.oiFlow(chain), sk: A.ivSkew(chain, spot), smirk: A.putSmirk(chain, spot), liq: A.liquidityScore(chain, lot, 0) });
    }
    if (!B.length) continue;
    const term = B.length >= 2 ? A.termStructure(B[0].atmIv, B[1].atmIv, B[0].dte, B[1].dte) : null;
    let ivRank = null; if (!isx) { if (B[0].atmIv > 0) { ivh.push(A.round(B[0].atmIv, 4)); if (ivh.length > 252) ivh.shift(); } if (ivh.length >= 20) ivRank = A.round(A.rangeRank(B[0].atmIv, ivh), 0); }
    let rets = null; const basis = fut != null ? fut - spot : null;
    B.forEach((b, slot) => {
      if (b.dte > 40 || b.dte < 2) return;
      const ver = A.directionScore({ closes, vixHistory: vh, pcrOi: b.pcr, maxPainStrike: b.mp, spot, expectedMove: b.em, flow: b.fl, skew: b.sk, basisPts: basis });
      const c = A.sellCandidates(b.chain, spot, b.t, b.em, { maxDelta: 0.25, minPremium: Math.max(isx ? 2 : 1, spot * 0.0004), lotSize: b.lot, ...(isx ? { quote: A.INDEX_SELL_OPTS.quote } : {}) });
      if (!c.length) return; rets ??= A.dailyLogReturns(bars);
      const sample = b.sf > 0 ? A.terminalSample(rets, A.tradingDaysTo(b.dte), b.sf) : null, mu = A.driftFromVerdict(ver);
      c.forEach((x, rk) => {
        const r = A.sellConviction({ ...(isx ? A.INDEX_SELL_OPTS : {}), type: x.type, strike: x.strike, ltp: x.mark ?? x.ltp, iv: x.iv, oi: x.oi, volume: x.volume, quote: { quality: x.quoteQuality, spreadPct: x.spreadPct, oiLots: x.oiLots, volume: x.volume }, lotSize: b.lot, spot, t: b.t, sigmaForecast: b.sf, mu, verdict: ver, ivRank: isx ? null : ivRank, gap: isx ? null : gap, term, smirk: b.smirk, sample });
        if (!r) return;
        out.push([d, H.sym, b.e, x.strike, x.type, slot, b.dte, b.lot, spot, x.ltp, x.volume, x.oiLots, x.delta, x.iv, b.sf, b.atmIv, rk, r.conviction, r.cushionSigmaF, r.pProfit, r.edgePct, r.tailReliance, ver.score, b.liq, bars.length, ...r.factors.map(z => z.s)].join(','));
      });
    });
  }
  fs.writeFileSync(S + '/scored/' + f.replace('.jsonl', '.csv'), out.join('\n') + '\n');
}
