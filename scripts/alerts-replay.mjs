// ---------------------------------------------------------------------------
// Replay archived snapshots through the alert engine, printing (never sending)
// the Telegram messages each data commit would have produced.
//
// The data cron commits every snapshot to `main` with ordinary commits, so the
// git history IS the archive. Each commit is replayed through the same run()
// that production uses — freshness, arming, diff, heartbeat — with the clock
// set to the commit time and a throwaway state dir.
//
//   npm run alerts:replay -- [--since 2026-09-01] [--ref origin/main]
//                            [--mode trade|watch] [--quiet]
//                            watch mode only: [--threshold 60] [--min-dte 10]
//                            [--top 3|all] [--move-min 3]
//
// Trade mode (the default, as in production) reads research/presets.json and
// also prints every closed trade and the total per lot.
//
// Needs real history: a shallow clone replays nothing
// (`git fetch --depth=5000 origin main` first). --quiet prints only the tally.
// ---------------------------------------------------------------------------

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { METAL_IDS } from "../src/lib/metals.mjs";
import { DEFAULT_MIN_DTE, DEFAULT_MODE, DEFAULT_MOVE_MIN, DEFAULT_THRESHOLD, DEFAULT_TOP_N, istDate, istTime, run } from "./alerts.mjs";
import { loadPresets } from "./trade-alerts.mjs";

const arg = (name, fallback = null) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const ref = arg("ref", "origin/main");
const since = arg("since", "2026-08-11"); // per-metal files start here
const threshold = Number(arg("threshold", DEFAULT_THRESHOLD));
const minDte = Number(arg("min-dte", DEFAULT_MIN_DTE));
// --top all / --move-min 1 reproduce the old "every strike, every move" rules.
const topArg = arg("top", String(DEFAULT_TOP_N));
const topN = topArg === "all" ? Infinity : Number(topArg);
const moveMin = Number(arg("move-min", DEFAULT_MOVE_MIN));
const quiet = process.argv.includes("--quiet");
const mode = arg("mode", DEFAULT_MODE);
const presets = mode === "trade" ? loadPresets() : null;

const git = (...a) => execFileSync("git", a, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
// A commodity added later (crude) has no file at older commits. That miss is
// expected, so keep git's "fatal: path ... does not exist" off the terminal.
const gitQuiet = (...a) =>
  execFileSync("git", a, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
const paths = METAL_IDS.map((id) => `public/data/${id}.json`);
const commits = git("log", ref, "--reverse", `--since=${since}`, "--format=%H %cI", "--", ...paths)
  .trim().split("\n").filter(Boolean).map((l) => l.split(" "));

const root = mkdtempSync(join(tmpdir(), "alerts-replay-"));
const dataDir = join(root, "data");
const stateDir = join(root, "state");
execFileSync("mkdir", ["-p", dataDir]);

let messages = 0;
const kinds = {};
const closed = [];
const perDay = new Map();
try {
  for (const [sha, at] of commits) {
    for (const id of METAL_IDS) {
      try {
        writeFileSync(join(dataDir, `${id}.json`), gitQuiet("show", `${sha}:public/data/${id}.json`));
      } catch {
        rmSync(join(dataDir, `${id}.json`), { force: true });
      }
    }
    // The alert step runs right after the data commit.
    const now = new Date(Date.parse(at) + 30_000);
    await run({
      dataDir, stateDir, now, threshold, minDte, topN, moveMin, mode, presets,
      log: () => {},
      // Count the events themselves rather than parsing message text, so the
      // tally survives any change to the Telegram layout.
      onEvents: (events) => {
        for (const e of events) {
          kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
          if (e.pos?.exitKind) closed.push(e.pos);
        }
      },
      send: (text) => {
        messages++;
        const d = istDate(now);
        perDay.set(d, (perDay.get(d) ?? 0) + 1);
        if (!quiet) console.log(`===== ${istDate(now)} ${istTime(now)} IST (commit ${sha.slice(0, 7)}) =====\n${text}\n`);
      },
    });
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

const days = [...perDay.values()];
if (mode === "trade") {
  const f = (t) => `${istDate(new Date(t.at))} ${t.metal.padEnd(6)} ${t.expiry} ${String(t.strike).padStart(6)} ${t.type} CONV ${String(t.conv).padStart(2)} sold ${t.prem} → ${t.exitKind.padEnd(7)} ${Number(t.exitPx).toFixed(2)} · ${Math.round(t.pnl)} ₹/lot · ${t.ret.toFixed(2)}% · ${t.days.toFixed(1)}d`;
  if (!quiet) console.log(closed.map(f).join("\n"));
  const tot = closed.reduce((a, t) => a + t.ret, 0);
  console.log(`Trade mode: ${closed.length} closed trades, ${closed.filter((t) => t.pnl > 0).length} won, ${tot.toFixed(1)}% of margin per lot in total, worst ${Math.min(0, ...closed.map((t) => t.ret)).toFixed(1)}%, by commodity ${JSON.stringify(closed.reduce((a, t) => ((a[t.metal] = (a[t.metal] ?? 0) + 1), a), {}))}.`);
}
console.log(
  `Replayed ${commits.length} data commits since ${since} ` +
    (mode === "trade" ? "in trade mode (research/presets.json): " : `at CONV ≥ ${threshold}, ${minDte}+ days left, top ${topArg} per commodity, moves ≥ ${moveMin}: `) +
    `${messages} messages ` +
    `(${JSON.stringify(kinds)}), on ${days.length} days, max ${Math.max(0, ...days)} in a day.`,
);
