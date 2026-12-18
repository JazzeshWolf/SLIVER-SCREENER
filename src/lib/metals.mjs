// ---------------------------------------------------------------------------
// THE METAL REGISTRY — one source of truth for every per-metal constant.
//
// Written as .mjs (with a companion metals.d.ts) because it has two consumers
// with different runtimes: the browser client (strict TS, bundled by Vite) and
// scripts/build-data.mjs (plain Node ESM, no build step). Duplicating these
// constants across the two is exactly the bug that already existed — the parity
// numbers lived in BOTH src/lib/basis.ts and scripts/build-data.mjs and had to
// be kept in sync by hand.
//
// PARITY. Every metal's import-parity fair value collapses to one formula:
//
//     FV = intlPrice × unitMult × usdInr × (1 + duty + gst)
//
// with only the constant changing. That is why this file is pure data — no
// per-metal functions, no switch statements downstream.
//
//     silver: $/oz × 32.1507   → ₹/kg    (troy oz per kg)
//     gold:   $/oz × 0.3215069 → ₹/10g   (= 10 g ÷ 31.1035 g/oz)
//     copper: $/lb × 2.20462   → ₹/kg    (lb per kg) — see parityConfidence
//     crude:  $/bbl × 1        → ₹/bbl   (no levies — see parityKind)
//
// Crude oil is not a metal, but it is an MCX option on a monthly future with
// the same plumbing, so it lives here too. Where it genuinely differs (what
// its "parity" means, where its curve comes from, which factors drive it) the
// difference is a registry field, not an `if (id === "crude")` downstream.
//
// UNITS. `quoteUnitsPerLot` is deliberately NOT called "lot size". MCX quotes
// gold in ₹ per 10 g but sells it in 100 g lots, so ₹/lot = premium × 10, not
// × 100. Naming the field after the quote unit makes the 10× error hard to
// write. Every ₹-per-lot number in the app (credit, margin, P&L) goes through
// this one field.
// ---------------------------------------------------------------------------

/** Grams in one troy ounce — the exact figure behind every bullion unit. */
const GRAMS_PER_TROY_OZ = 31.1035;

/** @type {Record<string, import("./metals").MetalConfig>} */
export const METALS = {
  silver: {
    id: "silver",
    label: "Silver",
    emoji: "🥈",
    family: "SILVER",
    sector: "bullion",
    // The contract the data pipeline actually pulls. The mini is the default
    // because it is what a retail premium seller trades; the big contract's
    // chain is deeper but its lot is 6× the margin.
    feedSymbol: "SILVERM",
    contracts: [
      { symbol: "SILVER", label: "SILVER (30 kg)", quoteUnitsPerLot: 30 },
      { symbol: "SILVERM", label: "SILVERM (5 kg)", quoteUnitsPerLot: 5 },
      { symbol: "SILVERMIC", label: "SILVERMIC (1 kg)", quoteUnitsPerLot: 1 },
    ],
    quoteUnit: "₹/kg",
    lotNoun: "kg",

    // --- import parity -----------------------------------------------------
    intlUnit: "$/oz",
    // Troy oz per kg. Frozen as this literal (not 1000/GRAMS_PER_TROY_OZ,
    // which is 32.150746) because AUDIT.md G1 hand-verified silver's fair
    // value to the rupee against it — changing it would move a live number.
    unitMult: 32.1507,
    // Effective Indian import levies. These step-change with duty
    // notifications: duty was hiked to 15% on 2026-05-13 (silver moved to the
    // DGFT "Restricted" category), on top of 3% GST.
    duty: 0.15,
    gst: 0.03,
    // Hand-verified to the rupee against the live snapshot (see AUDIT.md G1).
    parityConfidence: "verified",
    parityKind: "import",
    // Rough realized-vol multiple of gold, used ONLY to seed a flagged IV proxy
    // while the metal's own history is too short to compute realized vol.
    volBetaToGold: 1.6,
    curveFrom: "intl",

    // --- feeds -------------------------------------------------------------
    // COMEX reference for the term-structure ladder (contango/backwardation).
    // --- direction engine --------------------------------------------------
    // FULL weight table per horizon, written out rather than expressed as
    // deltas from a base: each column must sum to 1, and that is far easier to
    // verify (and test) when the numbers are all visible. Hand-set priors, NOT
    // backtested — same caveat as everywhere else in this app.
    // Sell-screener calibration. Silver's values are the app's originals — the
    // ones the CONV weights and filters were tuned against.
    screen: {
      minOi: 25,
      thinOi: 500,
      // The chain as a whole is too illiquid to rank honestly below this.
      minChainOi: 0,
      romDivisor: 250,
      // SPAN-like scan grid: how far to revalue the short leg.
      priceScan: 0.06,
      volScan: 0.25,
    },

    // MARGIN AS SHOWN — calibrated to the broker, separate from `screen` on
    // purpose (owner, 3 Oct 2026). `screen.priceScan` above stays the basis of
    // CONV, which is frozen; this scan only sizes the margin the screen DISPLAYS
    // and the returns quoted on it (EDGE, ROM, tail %, the Telegram ROM column).
    // MCX charges a short option about the same margin whatever its strike: a
    // flat share of the futures contract (future × lot). Owner's Sensibull:
    // 3 Oct 2026, SILVERM 27 Oct 210000 PE (7.8% out), future 227,850 →
    // ₹1,46,000 = 12.8%; 17 Dec 2026, SILVERM 28 Dec 130000 PE (15% out),
    // future 153,266 → ~₹99,000 = 12.9%. A ±20.4% price scan (used until
    // 17 Dec) matched the first and showed ₹55,275 for the second, nearly
    // doubling far strikes' ROM. Pinned by metals.test.ts.
    margin: { notionalShare: 0.128 },

    engine: {
      structuralBias: 0.6,
      structuralLabel: "Structural deficit bias",
      structuralNote:
        "Silver has run a multi-year physical supply deficit. A small, constant bullish prior; slow-moving, 1W/1M only.",
      macroKeys: ["dxy", "real10y"],
      weights: {
        dxy: { "1D": 0.24, "1W": 0.17, "1M": 0.13 },
        real10y: { "1D": 0.18, "1W": 0.14, "1M": 0.12 },
        metalMomo: { "1D": 0.22, "1W": 0.16, "1M": 0.12 },
        goldMomo: { "1D": 0.16, "1W": 0.13, "1M": 0.1 },
        longTrend: { "1D": 0.0, "1W": 0.05, "1M": 0.1 },
        mcxPositioning: { "1D": 0.12, "1W": 0.12, "1M": 0.12 },
        usdInr: { "1D": 0.08, "1W": 0.1, "1M": 0.1 },
        gsr: { "1D": 0.0, "1W": 0.05, "1M": 0.06 },
        structuralBias: { "1D": 0.0, "1W": 0.08, "1M": 0.15 },
      },
    },

    comex: { exchange: "COMEX", root: "SI", spot: "SI=F", months: { 2: "H", 4: "K", 6: "N", 8: "U", 11: "Z" } },

    // Google News queries + the regexes that split "about this metal" from
    // "about a driver of this metal". Copper's drivers are nothing like
    // bullion's, so these cannot be shared.
    news: {
      query: "silver price OR silver MCX OR silver demand OR silver squeeze",
      forecastQuery: "silver price forecast OR silver Fed OR silver dollar OR silver rally",
      trustedSubject: "silver",
      indirectQuery: "Federal Reserve rate decision OR US inflation CPI OR dollar index OR gold price outlook",
      directPattern: "silver|bullion|MCX",
      indirectPattern:
        "\\bgold\\b|precious metal|federal reserve|fomc|rate (cut|hike|decision)|inflation|\\bcpi\\b|dollar index|treasury yield|real yield|tariff|geopolit|safe[- ]?haven",
    },

    intlFeeds: {
      goldApi: "XAG", // also the browser-side live overlay (CORS-enabled)
      td: ["XAG/USD", "XAGUSD", "SILVER", "XAG"],
      yahoo: "SI=F",
      stooq: "xagusd",
    },
    cotCode: "084691", // CFTC — SILVER, COMMODITY EXCHANGE INC.

    // Fallback only. The real step is derived from the median gap between
    // listed strikes on the live chain, because MCX changes it (gold's option
    // strike interval went ₹100 → ₹500 on 2026-01-30).
    strikeStepFallback: 1000,
  },

  gold: {
    id: "gold",
    label: "Gold",
    emoji: "🥇",
    family: "GOLD",
    sector: "bullion",
    feedSymbol: "GOLDM",
    contracts: [
      // 100 g lot quoted in ₹/10 g → 10 quote units per lot, NOT 100.
      { symbol: "GOLDM", label: "GOLDM (100 g)", quoteUnitsPerLot: 10 },
    ],
    quoteUnit: "₹/10g",
    lotNoun: "10g",

    intlUnit: "$/oz",
    // $/oz → ₹/10g. Written as the exact quotient rather than a rounded
    // decimal: 0.321507 is off by ~7e-7, which is ₹0.11 on a ₹1.5 lakh quote.
    unitMult: 10 / GRAMS_PER_TROY_OZ,
    duty: 0.15, // same bullion regime as silver since 2026-05-13
    gst: 0.03,
    parityConfidence: "verified",
    parityKind: "import",
    volBetaToGold: 1.0,
    curveFrom: "intl",

    // Gold is a pure macro instrument: real yields carry the most weight of any
    // single factor in the app. There is no "gold leadership" factor here — it
    // IS gold — and the gold/silver ratio flips sign (a high ratio means gold
    // is expensive relative to silver, a mild headwind rather than a tailwind).
    // Gold is far calmer than silver, so the vol scan is narrower and a given
    // annualized return on margin is harder to come by — hence a lower ROM
    // divisor, or every leg would normalize to nearly zero.
    screen: {
      minOi: 25,
      thinOi: 300,
      minChainOi: 0,
      romDivisor: 150,
      priceScan: 0.04,
      volScan: 0.2,
    },

    // Margin as shown (see silver). Owner's Sensibull, 3 Oct 2026: SELL 1
    // GOLDM 29 Oct 160000 CE @ 400, future ~149,000 → ₹1,36,000 = 9.1% of
    // the contract. CONV keeps its ±4% scan.
    margin: { notionalShare: 0.091 },

    engine: {
      structuralBias: 0.2,
      structuralLabel: "Central-bank bid",
      structuralNote:
        "Sustained official-sector buying has been a persistent floor under gold. Small and constant — it is a level story, not a timing signal, so it is weighted well below silver's deficit prior.",
      macroKeys: ["dxy", "real10y"],
      weights: {
        dxy: { "1D": 0.26, "1W": 0.18, "1M": 0.14 },
        real10y: { "1D": 0.26, "1W": 0.25, "1M": 0.23 },
        metalMomo: { "1D": 0.24, "1W": 0.18, "1M": 0.14 },
        longTrend: { "1D": 0.0, "1W": 0.06, "1M": 0.11 },
        mcxPositioning: { "1D": 0.12, "1W": 0.12, "1M": 0.12 },
        usdInr: { "1D": 0.12, "1W": 0.12, "1M": 0.12 },
        gsrGold: { "1D": 0.0, "1W": 0.04, "1M": 0.05 },
        structuralBias: { "1D": 0.0, "1W": 0.05, "1M": 0.09 },
      },
    },

    comex: { exchange: "COMEX", root: "GC", spot: "GC=F", months: { 1: "G", 3: "J", 5: "M", 7: "Q", 11: "Z" } },

    news: {
      query: "gold price OR gold MCX OR gold demand OR central bank gold buying",
      forecastQuery: "gold price forecast OR gold Fed OR gold dollar OR gold rally",
      trustedSubject: "gold",
      indirectQuery: "Federal Reserve rate decision OR US inflation CPI OR dollar index OR real yields TIPS",
      directPattern: "gold|bullion|MCX",
      indirectPattern:
        "precious metal|federal reserve|fomc|rate (cut|hike|decision)|inflation|\\bcpi\\b|dollar index|treasury yield|real yield|central bank|\\betf\\b|geopolit|safe[- ]?haven",
    },

    intlFeeds: {
      goldApi: "XAU",
      td: ["XAU/USD"],
      yahoo: "GC=F",
      stooq: "xauusd",
    },
    cotCode: "088691", // CFTC — GOLD, COMMODITY EXCHANGE INC.

    strikeStepFallback: 500, // MCX widened gold's interval ₹100 → ₹500 (2026-01-30)
  },

  copper: {
    id: "copper",
    label: "Copper",
    emoji: "🟠",
    family: "COPPER",
    sector: "base",
    feedSymbol: "COPPER",
    contracts: [{ symbol: "COPPER", label: "COPPER (2500 kg)", quoteUnitsPerLot: 2500 }],
    quoteUnit: "₹/kg",
    lotNoun: "kg",

    // PARITY CAVEAT — read before trusting a copper basis number.
    // MCX copper tracks LME, but the only free daily copper price feed is
    // COMEX HG ($/lb). Through the US Section 232 tariff regime COMEX has run
    // ~$500–600/t ABOVE LME, so a COMEX-anchored parity is biased high by a
    // policy spread that has nothing to do with Indian import economics.
    // Hence parityConfidence:"approximate" — the UI must flag or suppress the
    // copper basis rather than present it as a clean import-parity read.
    // Switching to LME cash ($/t) means unitMult 0.001 and nothing else.
    intlUnit: "$/lb",
    unitMult: 2.20462, // lb per kg
    // Base-metal levies, NOT the bullion regime: refined copper carries BCD,
    // not the 10% BCD + 5% AIDC that gold and silver do.
    duty: 0.05,
    gst: 0.18,
    parityConfidence: "approximate",
    parityKind: "import",
    volBetaToGold: 1.3,
    curveFrom: "intl",

    // Copper is an industrial metal, so the bullion factor set does not
    // transfer. Real yields barely matter (there is no opportunity-cost story
    // for a metal you buy to consume); the dollar matters MORE, because copper
    // has no safe-haven bid to offset dollar strength. Gold leadership is
    // replaced by the copper/gold ratio, the cleanest free growth proxy.
    // COPPER LIQUIDITY GATE. MCX copper options are genuinely thin — order of a
    // couple of thousand OTM contracts across the whole chain, against silver's
    // deep book. Silver's OI>=25 floor would happily surface copper legs nobody
    // will fill, and a ranked shortlist reads as a recommendation. So the floor
    // is raised, "thin" starts much earlier, and minChainOi lets the UI refuse
    // to rank at all when the whole chain is too quiet to trust.
    screen: {
      minOi: 100,
      thinOi: 250,
      minChainOi: 1500,
      romDivisor: 120,
      priceScan: 0.05,
      volScan: 0.22,
    },

    // Margin as shown (see silver). Owner's Sensibull, 3 Oct 2026: SELL 1
    // COPPER 23 Oct 1500 CE @ 2.78, future 1,398.95 → ₹3,26,000 = 9.3% of
    // the contract. CONV keeps its ±5% scan.
    margin: { notionalShare: 0.093 },

    engine: {
      structuralBias: 0.3,
      structuralLabel: "Tight concentrate / electrification demand",
      structuralNote:
        "Concentrate is scarce (spot treatment charges have gone negative) while grid build-out, EVs and data centres add demand. A modest constant bullish prior — deliberately half silver's, because copper's tightness is more cyclical and can unwind fast.",
      // Real yields are near-irrelevant to a metal you buy to consume, so
      // copper's non-price pillar is the dollar plus the growth proxy.
      macroKeys: ["dxy", "copperGold"],
      weights: {
        dxy: { "1D": 0.26, "1W": 0.22, "1M": 0.18 },
        real10y: { "1D": 0.06, "1W": 0.05, "1M": 0.04 },
        metalMomo: { "1D": 0.26, "1W": 0.2, "1M": 0.16 },
        copperGold: { "1D": 0.14, "1W": 0.12, "1M": 0.1 },
        longTrend: { "1D": 0.0, "1W": 0.06, "1M": 0.11 },
        mcxPositioning: { "1D": 0.16, "1W": 0.14, "1M": 0.14 },
        usdInr: { "1D": 0.12, "1W": 0.12, "1M": 0.12 },
        structuralBias: { "1D": 0.0, "1W": 0.09, "1M": 0.15 },
      },
    },

    comex: { exchange: "COMEX", root: "HG", spot: "HG=F", months: { 2: "H", 4: "K", 6: "N", 8: "U", 11: "Z" } },

    // Copper is an industrial metal: its news is mines, smelters, tariffs,
    // inventories and China — not the Fed and not safe-haven flows.
    news: {
      query: "copper price OR copper LME OR copper MCX OR copper smelter OR copper mine supply",
      forecastQuery: "copper price forecast OR copper demand China OR copper inventories OR copper tariff",
      trustedSubject: "copper",
      indirectQuery:
        "China manufacturing PMI OR China stimulus copper OR LME inventories OR Section 232 copper tariff OR grid investment data centre demand",
      directPattern: "copper|\\bLME\\b|MCX",
      indirectPattern:
        "china|pmi|manufactur|smelter|treatment charge|tc/rc|inventor|warehouse|stockpile|tariff|section 232|dollar index|grid|data cent(er|re)|electric vehicle|construction|stimulus",
    },

    intlFeeds: {
      goldApi: null, // no free CORS spot API → copper has no browser live overlay
      td: [],
      yahoo: "HG=F",
      stooq: "hg.f",
    },
    cotCode: "085692", // CFTC — COPPER- #1, COMMODITY EXCHANGE INC.

    strikeStepFallback: 5, // ₹/kg; tick is ₹0.05
  },

  crude: {
    id: "crude",
    label: "Crude Oil",
    emoji: "🛢️",
    family: "CRUDEOIL",
    sector: "energy",
    // The mini is the default for the same reason SILVERM is: it is what a
    // retail premium seller trades. The big contract's lot is 10× the margin.
    feedSymbol: "CRUDEOILM",
    contracts: [
      { symbol: "CRUDEOIL", label: "CRUDEOIL (100 bbl)", quoteUnitsPerLot: 100 },
      { symbol: "CRUDEOILM", label: "CRUDEOILM (10 bbl)", quoteUnitsPerLot: 10 },
    ],
    quoteUnit: "₹/bbl",
    lotNoun: "bbl",

    // PARITY IS THE SETTLEMENT FORMULA, NOT AN IMPORT COST. MCX crude settles
    // on the NYMEX WTI price converted at the RBI reference rate — that is how
    // the April 2020 contract settled at −₹2,884 (−$37.63 × ₹76.6). No barrel
    // is imported through it, so there is no duty, no GST and no domestic
    // premium to read: the "basis" is feed timing and the FX fix, and it is
    // zero at expiry by construction.
    intlUnit: "$/bbl",
    unitMult: 1,
    duty: 0,
    gst: 0,
    // By construction rather than hand-verified: the formula is the exchange's
    // own, so there is nothing to approximate (unlike copper's COMEX/LME gap).
    parityConfidence: "verified",
    parityKind: "settlement",
    volBetaToGold: 2.2,
    // Crude's curve is read off MCX's own futures strip, which the pipeline
    // already fetches: it IS the WTI curve in rupees, since MCX settles on it.
    // The Yahoo front-vs-spot fallback the metals use would compare the front
    // future with itself (crude's only price series is that future) and turn
    // feed timing into a fake contango.
    curveFrom: "mcx",

    // The mini's book is shallower than the big contract's, so minChainOi is a
    // light gate: below it, refuse to rank at all.
    //
    // MARGIN IS CALIBRATED TO THE BROKER, NOT TO VOLATILITY (2026-10-01). The
    // first cut scanned ±8% (crude's daily vol, scaled the way the metals'
    // scans are) and modelled ~₹3,100 a lot — but MCX margins crude far above
    // its volatility. Owner's Sensibull, 1 Oct 2026: SELL 1 CRUDEOILM 15 Oct
    // 7500 PE, future 8,883 → standalone margin ₹27,392. A ±46% scan models
    // ~₹27,900 for that leg. With ±8% the EDGE column read 11.5% of margin
    // where the trade really paid ~2%, and the inflated return lifted CONV
    // (67 → 56 on that strike). Pinned by metals.test.ts; re-check against
    // the broker if MCX changes crude's margins.
    screen: {
      minOi: 25,
      thinOi: 300,
      minChainOi: 500,
      romDivisor: 250,
      priceScan: 0.46,
      volScan: 0.3,
    },

    // NO FIXED STRUCTURAL OPINION (owner's call, 2026-09-26). Crude's supply
    // story is read live from the futures curve instead: the weight a static
    // prior would carry sits on `termStructure`, and the screen says in words
    // what the curve says (src/lib/curveRead.ts). The first live run showed
    // why — a hand-set "supply overhang" prior met a steeply backwardated,
    // tight market.
    engine: {
      structuralBias: 0,
      structuralLabel: "No fixed prior — read live from the curve",
      structuralNote:
        "Crude carries no hand-set structural opinion: its supply story is read live from the futures curve, which gets the weight a fixed prior would.",
      // No real-yield story and no gold relationship. What stands in for the
      // bullion macro pillar is the dollar plus the futures curve — the one
      // free, live read on physical supply and demand.
      macroKeys: ["dxy", "termStructure"],
      weights: {
        dxy: { "1D": 0.14, "1W": 0.12, "1M": 0.1 },
        metalMomo: { "1D": 0.34, "1W": 0.24, "1M": 0.18 },
        longTrend: { "1D": 0.0, "1W": 0.08, "1M": 0.14 },
        mcxPositioning: { "1D": 0.2, "1W": 0.16, "1M": 0.12 },
        usdInr: { "1D": 0.16, "1W": 0.14, "1M": 0.12 },
        termStructure: { "1D": 0.16, "1W": 0.26, "1M": 0.34 },
      },
    },

    // Reference contract only: the curve comes from MCX (curveFrom above), and
    // this block supplies the exchange name for the COT card. NYMEX lists every
    // month, and each stops trading ~3 business days before the 25th of the
    // month BEFORE delivery.
    comex: {
      exchange: "NYMEX",
      root: "CL",
      spot: "CL=F",
      months: { 0: "F", 1: "G", 2: "H", 3: "J", 4: "K", 5: "M", 6: "N", 7: "Q", 8: "U", 9: "V", 10: "X", 11: "Z" },
    },

    // Crude's news is OPEC+, inventories, refiners and geopolitics. The direct
    // pattern names the crude complex rather than bare "oil", which in Indian
    // business news is as likely to mean palm or edible oil.
    news: {
      query: "crude oil price OR MCX crude OR WTI crude OR Brent crude",
      forecastQuery: "oil price forecast OR OPEC+ output OR crude oil demand OR crude inventories",
      trustedSubject: "crude oil",
      indirectQuery:
        "OPEC+ meeting OR EIA crude inventories OR Middle East oil supply OR Russia oil sanctions OR China oil demand",
      directPattern: "crude|brent|\\bwti\\b|opec|\\boil (price|prices|market|demand|supply|output|futures)|MCX",
      indirectPattern:
        "opec|\\beia\\b|\\biea\\b|inventor|stockpile|cushing|refiner|gasoline|distillate|shale|rig count|middle east|iran|israel|saudi|russia|sanction|hormuz|red sea|hurricane|china|dollar index|federal reserve|recession|geopolit",
    },

    intlFeeds: {
      goldApi: null, // no free CORS crude quote → no browser live overlay, like copper
      td: [], // spare the free Twelve Data credits: Yahoo's CL=F is the front future MCX tracks
      yahoo: "CL=F",
      stooq: "cl.f",
    },
    cotCode: "067651", // CFTC — WTI-PHYSICAL (CRUDE OIL, LIGHT SWEET), NYMEX

    strikeStepFallback: 50, // ₹/bbl
  },
};

/** Metal ids in the order the picker shows them. */
export const METAL_IDS = ["silver", "gold", "copper", "crude"];

/**
 * Every contract symbol the registry knows, across all metals. Passed to the
 * instrument matcher as the "siblings" set so a longer relative (SILVERMIC vs
 * SILVERM, GOLDM vs GOLD) can never leak into another contract's chain.
 */
export function allContractSymbols() {
  return METAL_IDS.flatMap((id) => METALS[id].contracts.map((c) => c.symbol));
}

/** The metal the app opens on when nothing is persisted. */
export const DEFAULT_METAL = "silver";

/** Look up a metal, falling back to the default rather than throwing. */
export function metalFor(id) {
  return METALS[String(id ?? "").toLowerCase()] ?? METALS[DEFAULT_METAL];
}

/**
 * Which metal owns an MCX contract symbol (SILVERM → silver, GOLDM → gold).
 * Matched against the registry's declared contracts by EXACT symbol, then by
 * longest-prefix — never a bare `startsWith`, which is what let "GOLD" swallow
 * GOLDM/GOLDPETAL and mix contracts of different lot sizes into one chain.
 */
export function metalForSymbol(symbol) {
  const s = String(symbol ?? "").toUpperCase();
  if (!s) return METALS[DEFAULT_METAL];
  for (const id of METAL_IDS) {
    if (METALS[id].contracts.some((c) => c.symbol === s)) return METALS[id];
  }
  // A family member we do not list (GOLDPETAL, GOLDGUINEA): resolve by the
  // base commodity name. Longest family wins so nothing is ambiguous. This
  // matters because the old normalizeSymbol() sent every unrecognized symbol
  // to SILVER's 30 kg lot — a gold leg would have been mispriced 3×.
  let best = null;
  let bestLen = 0;
  for (const id of METAL_IDS) {
    const fam = METALS[id].family;
    if (s.startsWith(fam) && fam.length > bestLen) {
      best = METALS[id];
      bestLen = fam.length;
    }
  }
  return best ?? METALS[DEFAULT_METAL];
}

/**
 * The single parity multiplier: ₹ per quote unit, per unit of international
 * price. Kept here so the client and the builder can never disagree about it.
 */
export function parityMult(metal) {
  return metal.unitMult * (1 + metal.duty + metal.gst);
}

/**
 * ₹ quote units in one lot of `symbol` (e.g. SILVERM → 5, GOLDM → 10).
 * Falls back to the metal's default contract for an unknown symbol rather than
 * silently picking the biggest lot — the old normalizeSymbol() defaulted any
 * unrecognized symbol to SILVER's 30 kg, which would misprice a GOLDM leg 3×.
 */
export function quoteUnitsPerLot(metal, symbol) {
  const s = String(symbol ?? "").toUpperCase();
  const exact = metal.contracts.find((c) => c.symbol === s);
  if (exact) return exact.quoteUnitsPerLot;
  const def = metal.contracts.find((c) => c.symbol === metal.feedSymbol);
  return (def ?? metal.contracts[0]).quoteUnitsPerLot;
}

/**
 * Derive the chain's strike step from the listed strikes — the exchange changes
 * these (gold went ₹100 → ₹500 in Jan 2026), so the registry value is only a
 * fallback for an empty/1-strike chain. Uses the MEDIAN gap so a single missing
 * strike or a stray far-OTM listing can't skew it.
 */
export function strikeStep(metal, chain) {
  const strikes = [...new Set((chain ?? []).map((o) => o.strike).filter((s) => s > 0))].sort(
    (a, b) => a - b,
  );
  if (strikes.length < 3) return metal.strikeStepFallback;
  const gaps = [];
  for (let i = 1; i < strikes.length; i++) {
    const g = strikes[i] - strikes[i - 1];
    if (g > 0) gaps.push(g);
  }
  if (!gaps.length) return metal.strikeStepFallback;
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}
