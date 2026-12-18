// ---------------------------------------------------------------------------
// The metal registry — units, parity and contract resolution.
//
// The lot-multiplier tests here guard the single most dangerous number in the
// app. MCX sells gold in 100 g lots but QUOTES it per 10 g, so ₹/lot is
// premium × 10. Getting that wrong makes every credit, margin and P&L figure
// on the gold screens off by 10×, with nothing anywhere to flag it.
// ---------------------------------------------------------------------------

import { describe, it, expect } from "vitest";
import {
  METALS,
  METAL_IDS,
  allContractSymbols,
  metalFor,
  metalForSymbol,
  parityMult,
  quoteUnitsPerLot,
  strikeStep,
} from "./metals.mjs";
import { fairValue, basis, premiumPct, toIntlPrice } from "./basis";
import { spanScanMargin } from "./options";

describe("registry integrity", () => {
  it("exposes exactly the four commodities, each self-consistent", () => {
    expect(METAL_IDS).toEqual(["silver", "gold", "copper", "crude"]);
    for (const id of METAL_IDS) {
      const m = METALS[id];
      expect(m.id).toBe(id);
      expect(m.contracts.length).toBeGreaterThan(0);
      // The symbol the pipeline pulls must be one this metal actually lists,
      // otherwise lot sizing silently falls back to a different contract.
      expect(m.contracts.map((c) => c.symbol)).toContain(m.feedSymbol);
      expect(m.unitMult).toBeGreaterThan(0);
      expect(m.duty).toBeGreaterThanOrEqual(0);
      expect(m.gst).toBeGreaterThanOrEqual(0);
      expect(m.cotCode).toMatch(/^\d{6}$/);
      expect(m.strikeStepFallback).toBeGreaterThan(0);
      expect(["bullion", "base", "energy"]).toContain(m.sector);
      expect(["import", "settlement"]).toContain(m.parityKind);
      expect(["intl", "mcx"]).toContain(m.curveFrom);
      expect(m.volBetaToGold).toBeGreaterThan(0);
      expect(m.comex.exchange).toMatch(/^[A-Z]+$/);
    }
  });

  it("only names weighted factors as a metal's macro pillar", () => {
    // A typo here would silently switch off the guard that stops a score
    // riding on momentum alone — the pillar would never count as present.
    for (const id of METAL_IDS) {
      const { macroKeys, weights } = METALS[id].engine;
      expect(macroKeys.length, id).toBeGreaterThan(0);
      for (const k of macroKeys) expect(weights, `${id} ${k}`).toHaveProperty(k);
    }
  });

  it("has no duplicate contract symbols across metals", () => {
    const all = allContractSymbols();
    expect(new Set(all).size).toBe(all.length);
  });

  it("falls back to silver for an unknown id rather than throwing", () => {
    expect(metalFor("platinum").id).toBe("silver");
    expect(metalFor(null).id).toBe("silver");
    expect(metalFor("GOLD").id).toBe("gold"); // case-insensitive
  });
});

describe("lot multipliers — ₹ per lot", () => {
  // The regression this whole field name exists to prevent.
  it("GOLDM is 10 quote units per lot, NOT 100", () => {
    expect(quoteUnitsPerLot(METALS.gold, "GOLDM")).toBe(10);
  });

  it("gives the right ₹/lot credit for a real premium on each metal", () => {
    // A 2,500 premium on one lot, per metal.
    expect(2500 * quoteUnitsPerLot(METALS.silver, "SILVERM")).toBe(12_500); // 5 kg
    expect(2500 * quoteUnitsPerLot(METALS.silver, "SILVER")).toBe(75_000); // 30 kg
    expect(2500 * quoteUnitsPerLot(METALS.silver, "SILVERMIC")).toBe(2_500); // 1 kg
    expect(2500 * quoteUnitsPerLot(METALS.gold, "GOLDM")).toBe(25_000); // 100 g @ ₹/10g
    expect(2500 * quoteUnitsPerLot(METALS.copper, "COPPER")).toBe(6_250_000); // 2500 kg
    expect(2500 * quoteUnitsPerLot(METALS.crude, "CRUDEOILM")).toBe(25_000); // 10 bbl
    expect(2500 * quoteUnitsPerLot(METALS.crude, "CRUDEOIL")).toBe(250_000); // 100 bbl
  });

  it("prices a CRUDEOILM leg on the mini's 10 bbl, not the big contract's 100", () => {
    // The two crude contracts share a chain's strike range and differ 10× in
    // lot, the same trap as SILVER vs SILVERM.
    expect(quoteUnitsPerLot(METALS.crude, "CRUDEOILM")).toBe(10);
    expect(quoteUnitsPerLot(METALS.crude, "CRUDEOIL")).toBe(100);
  });

  it("falls back to the metal's own feed contract for an unknown symbol", () => {
    // The old normalizeSymbol() sent anything unrecognized to SILVER's 30 kg,
    // which would have mispriced a gold leg 3×.
    expect(quoteUnitsPerLot(METALS.gold, "NONSENSE")).toBe(10);
    expect(quoteUnitsPerLot(METALS.silver, "NONSENSE")).toBe(5);
    expect(quoteUnitsPerLot(METALS.copper, "NONSENSE")).toBe(2500);
    expect(quoteUnitsPerLot(METALS.crude, "NONSENSE")).toBe(10);
  });
});

describe("metalForSymbol", () => {
  it("resolves each registered contract to its own metal", () => {
    expect(metalForSymbol("SILVERM").id).toBe("silver");
    expect(metalForSymbol("SILVERMIC").id).toBe("silver");
    expect(metalForSymbol("GOLDM").id).toBe("gold");
    expect(metalForSymbol("COPPER").id).toBe("copper");
    expect(metalForSymbol("CRUDEOILM").id).toBe("crude");
    expect(metalForSymbol("CRUDEOIL").id).toBe("crude");
  });

  it("resolves an unlisted family member by longest prefix", () => {
    // GOLDPETAL isn't in the registry, but it is unambiguously gold — and must
    // NOT fall through to silver the way the old default did.
    expect(metalForSymbol("GOLDPETAL").id).toBe("gold");
    expect(metalForSymbol("GOLDGUINEA").id).toBe("gold");
    expect(metalForSymbol("crudeoilm").id).toBe("crude"); // case-insensitive
  });
});

describe("import parity", () => {
  it("reproduces the hand-verified silver figure from AUDIT.md G1", () => {
    // XAG 64.96 × 32.1507 oz/kg × INR 94.33 × 1.18 → ~₹232,47x per kg.
    const fv = fairValue(METALS.silver, 64.96, 94.33);
    expect(fv).not.toBeNull();
    expect(fv!).toBeCloseTo(232_471, -1); // within ₹10 of the audited value
  });

  it("prices gold per 10 g, not per ounce or per kg", () => {
    // $4378.2/oz ÷ 31.1035 g/oz × 10 g × 95.44 × 1.18.
    const fv = fairValue(METALS.gold, 4378.2, 95.44)!;
    const byHand = (4378.2 / 31.1035) * 10 * 95.44 * 1.18;
    expect(fv).toBeCloseTo(byHand, 2);
    // Sanity band: a ₹/10g gold quote is ~1.5 lakh at these inputs — three
    // orders of magnitude from the ₹/kg figure a wrong unitMult would give.
    expect(fv).toBeGreaterThan(100_000);
    expect(fv).toBeLessThan(300_000);
  });

  it("converts copper from $/lb to ₹/kg", () => {
    const fv = fairValue(METALS.copper, 5.5, 95.44)!;
    const byHand = 5.5 * 2.20462 * 95.44 * (1 + 0.05 + 0.18);
    expect(fv).toBeCloseTo(byHand, 4);
  });

  it("prices crude as WTI × USD-INR with no levies — MCX's settlement formula", () => {
    // MCX crude settles on NYMEX WTI at the RBI rate. Nothing is imported, so
    // a duty or GST here would invent a permanent fake "discount".
    const fv = fairValue(METALS.crude, 65.2, 95.44)!;
    expect(fv).toBeCloseTo(65.2 * 95.44, 6);
    expect(METALS.crude.duty).toBe(0);
    expect(METALS.crude.gst).toBe(0);
    expect(METALS.crude.parityKind).toBe("settlement");
    for (const id of ["silver", "gold", "copper"]) expect(METALS[id].parityKind, id).toBe("import");
  });

  it("flags copper's parity as approximate and bullion's as verified", () => {
    // Copper's only free price feed is COMEX while MCX tracks LME, and the US
    // §232 tariff has held them hundreds of dollars a tonne apart — the UI has
    // to be able to say so rather than present a clean-looking basis.
    expect(METALS.copper.parityConfidence).toBe("approximate");
    expect(METALS.silver.parityConfidence).toBe("verified");
    expect(METALS.gold.parityConfidence).toBe("verified");
  });

  it("round-trips MCX price back to the international price", () => {
    for (const id of METAL_IDS) {
      const m = METALS[id];
      const intl = 100;
      const fv = fairValue(m, intl, 90)!;
      expect(toIntlPrice(m, fv, 90)!).toBeCloseTo(intl, 6);
    }
  });

  it("returns null for missing or non-positive inputs instead of guessing", () => {
    expect(fairValue(METALS.silver, null, 94)).toBeNull();
    expect(fairValue(METALS.silver, 64, null)).toBeNull();
    expect(fairValue(METALS.silver, 0, 94)).toBeNull();
    expect(fairValue(METALS.silver, 64, -1)).toBeNull();
  });

  it("computes basis and premium against fair value", () => {
    expect(basis(240_000, 232_471)).toBe(7_529);
    expect(premiumPct(240_000, 200_000)).toBeCloseTo(20, 6);
    expect(basis(null, 1)).toBeNull();
    expect(premiumPct(1, 0)).toBeNull();
  });

  it("keeps silver's parity multiplier at its pre-refactor value", () => {
    // Guards the P1 promise that silver's numbers do not move.
    expect(parityMult(METALS.silver)).toBeCloseTo(32.1507 * 1.18, 10);
  });
});

describe("crude margin model — calibrated to the broker", () => {
  it("models the owner's real CRUDEOILM margin within 10%", () => {
    // Sensibull, 1 Oct 2026: SELL 1 CRUDEOILM 15 Oct 7500 PE with the future
    // at 8,883 → standalone margin ₹27,392 per lot. Strike IV ~65.7%, 14 days.
    // The first cut (a ±8% scan) modelled ~₹2,500 — nine times too low, which
    // inflated crude's EDGE and CONV.
    const { priceScan, volScan } = METALS.crude.screen;
    const perBbl = spanScanMargin(8883, 7500, 14 / 365, 0.657, "PE", { priceScan, volScan });
    const perLot = perBbl * quoteUnitsPerLot(METALS.crude, "CRUDEOILM");
    expect(perLot).toBeGreaterThan(27_392 * 0.9);
    expect(perLot).toBeLessThan(27_392 * 1.1);
  });
});

describe("metal margins shown — calibrated to the broker", () => {
  // Owner's Sensibull standalone margin for SELL 1 lot. CONV is still scored
  // on `screen.priceScan` (frozen); this pins only the margin the screen
  // displays and the returns quoted on it. The two silver legs sit 7.8% and
  // 15% out of the money and cost the same share of the contract: MCX's margin
  // is flat across strikes (a price scan matched the first and halved the
  // second).
  const legs = [
    { id: "silver", symbol: "SILVERM", label: "210000 PE, 3 Oct", F: 227850, broker: 146_000 },
    { id: "silver", symbol: "SILVERM", label: "130000 PE, 17 Dec", F: 153266, broker: 99_000 },
    { id: "gold", symbol: "GOLDM", label: "160000 CE, 3 Oct", F: 149000, broker: 136_000 },
    { id: "copper", symbol: "COPPER", label: "1500 CE, 3 Oct", F: 1398.95, broker: 326_000 },
  ] as const;
  for (const L of legs) {
    it(`models the owner's real ${L.symbol} ${L.label} margin within 5%`, () => {
      const share = METALS[L.id].margin?.notionalShare;
      expect(share, L.id).toBeDefined();
      const perLot = share! * L.F * quoteUnitsPerLot(METALS[L.id], L.symbol);
      expect(perLot).toBeGreaterThan(L.broker * 0.95);
      expect(perLot).toBeLessThan(L.broker * 1.05);
    });
  }

  it("crude needs no separate display margin: its screen scan is already the broker's", () => {
    expect(METALS.crude.margin).toBeUndefined();
  });
});

describe("strikeStep", () => {
  const chainOf = (strikes: number[]) => strikes.map((strike) => ({ strike }));

  it("derives the step from the listed strikes", () => {
    expect(strikeStep(METALS.silver, chainOf([120000, 121000, 122000, 123000]))).toBe(1000);
    expect(strikeStep(METALS.gold, chainOf([130000, 130500, 131000, 131500]))).toBe(500);
    expect(strikeStep(METALS.crude, chainOf([5400, 5450, 5500, 5550, 5600]))).toBe(50);
  });

  it("uses the median gap, so one missing strike cannot skew it", () => {
    // 122000 absent → one 2000 gap among 1000s.
    expect(strikeStep(METALS.silver, chainOf([120000, 121000, 123000, 124000, 125000]))).toBe(1000);
  });

  it("falls back to the registry value only when the chain is too thin", () => {
    expect(strikeStep(METALS.gold, [])).toBe(METALS.gold.strikeStepFallback);
    expect(strikeStep(METALS.gold, chainOf([130000]))).toBe(METALS.gold.strikeStepFallback);
    expect(strikeStep(METALS.copper, null)).toBe(METALS.copper.strikeStepFallback);
  });

  it("tracks an exchange step change rather than trusting the constant", () => {
    // MCX widened gold's option interval ₹100 → ₹500 on 2026-01-30. A live
    // chain on the OLD step must still be read correctly.
    expect(strikeStep(METALS.gold, chainOf([130000, 130100, 130200, 130300]))).toBe(100);
  });
});
