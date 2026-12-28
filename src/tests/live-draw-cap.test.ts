import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { maxDrawUnits } from "@/lib/domain/covenant";
import {
  DRAW_PRESET_UNITS,
  liveSignetDrawCapHelperText,
  liveSignetDrawCapUnits,
  liveSignetDrawOffer,
} from "@/lib/live-draw-cap";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("live signet draw cap", () => {
  it("caps a live signet draw at floor(MAX_TEST_SATS / CREDIT_UNIT_SATS)", () => {
    expect(liveSignetDrawCapUnits({ live: true, network: "signet", maxTestSats: 5000, creditUnitSats: 10 })).toBe(500);
  });

  it("does not apply the live test cap in fixture mode", () => {
    expect(liveSignetDrawCapUnits({ live: false, network: "signet", maxTestSats: 5000, creditUnitSats: 10 })).toBeNull();
    const offer = liveSignetDrawOffer({
      healthMaxDrawable: 4000,
      amountUnits: 100,
      live: false,
      network: "signet",
      maxTestSats: 5000,
      creditUnitSats: 10,
    });
    expect(offer.capUnits).toBeNull();
    expect(offer.maxDrawable).toBe(4000);
    expect(offer.sliderMaxUnits).toBeGreaterThan(500);
    expect(offer.presets).toEqual([...DRAW_PRESET_UNITS]);
  });

  it("never offers more than 500 units per draw on a 50,000-sat live signet vault", () => {
    const healthMaxDrawable = maxDrawUnits({
      collateralSats: 50_000,
      creditLimitUnits: 5_000,
      debtUnits: 0,
      minHealthBps: 12_500,
      state: "COLLATERALIZED",
    });
    expect(healthMaxDrawable).toBeGreaterThan(500);

    const offer = liveSignetDrawOffer({
      healthMaxDrawable,
      amountUnits: 100,
      live: true,
      network: "signet",
      maxTestSats: 5000,
      creditUnitSats: 10,
    });

    expect(offer.capUnits).toBe(500);
    expect(offer.maxDrawable).toBe(500);
    expect(offer.sliderMaxUnits).toBeLessThanOrEqual(500);
    expect(offer.presets.every((value) => value <= 500)).toBe(true);
    expect(Math.max(offer.maxDrawable, offer.sliderMaxUnits, ...offer.presets)).toBeLessThanOrEqual(500);
  });

  it("explains the live signet per-draw test cap from MAX_TEST_SATS", () => {
    const text = liveSignetDrawCapHelperText(500, 5000, 10);
    expect(text).toMatch(/Live signet draws are capped at 500 units per draw/);
    expect(text).toMatch(/MAX_TEST_SATS/);
    expect(text.includes("\u2014")).toBe(false);
    expect(text).not.toMatch(/vercel\.app/i);
  });

  it("wires the terminal slider, presets, and Max drawable through the live signet cap", () => {
    const terminal = readFileSync(path.join(ROOT, "src/app/vault/vault-terminal.tsx"), "utf8");
    expect(terminal).toContain("liveSignetDrawOffer");
    expect(terminal).toContain("policy?.maxTestSats");
    expect(terminal).toContain("drawOffer.sliderMaxUnits");
    expect(terminal).toContain("drawPresets.map");
    expect(terminal).toContain("liveDrawCapNote");
    expect(terminal).toContain("maxDrawable.toLocaleString()");
    expect(terminal.includes("\u2014")).toBe(false);
    expect(terminal).not.toMatch(/vercel\.app/i);
  });
});
