/**
 * Live signet per-draw test cap.
 *
 * MAX_TEST_SATS limits each live DRAW obligation. The terminal uses this
 * helper so the slider, presets, and Max drawable never offer more units
 * than floor(maxTestSats / creditUnitSats). Fixture mode is not capped.
 */

export const DRAW_PRESET_UNITS = [50, 100, 250] as const;

export function liveSignetDrawCapUnits(options: {
  live: boolean;
  network?: string | null;
  maxTestSats?: number | null;
  creditUnitSats: number;
}): number | null {
  if (!options.live) return null;
  // MAX_TEST_SATS is a test-network guard. Mainnet live draws are not sandboxed by it.
  if (options.network === "mainnet") return null;
  const { maxTestSats, creditUnitSats } = options;
  if (!Number.isInteger(maxTestSats) || (maxTestSats ?? 0) <= 0) return null;
  if (!Number.isInteger(creditUnitSats) || creditUnitSats <= 0) return null;
  return Math.floor((maxTestSats as number) / creditUnitSats);
}

export function capDrawUnits(units: number, capUnits: number | null): number {
  if (capUnits == null) return units;
  if (!Number.isFinite(units) || units <= 0) return 0;
  return Math.min(units, capUnits);
}

export function cappedDrawPresets(presets: readonly number[], capUnits: number | null): number[] {
  if (capUnits == null) return [...presets];
  return presets.filter((value) => Number.isInteger(value) && value > 0 && value <= capUnits);
}

export function liveSignetDrawCapHelperText(capUnits: number, maxTestSats: number, creditUnitSats: number): string {
  return (
    `Live signet draws are capped at ${capUnits.toLocaleString()} units per draw. ` +
    `MAX_TEST_SATS limits each live transaction to ${maxTestSats.toLocaleString()} sats ` +
    `(${creditUnitSats.toLocaleString()} sats per unit).`
  );
}

/** Offered live-signet draw controls for a vault, after the health ceiling and the test cap. */
export function liveSignetDrawOffer(options: {
  healthMaxDrawable: number;
  amountUnits: number;
  live: boolean;
  network?: string | null;
  maxTestSats?: number | null;
  creditUnitSats: number;
  presets?: readonly number[];
}): {
  capUnits: number | null;
  maxDrawable: number;
  sliderMaxUnits: number;
  presets: number[];
} {
  const capUnits = liveSignetDrawCapUnits(options);
  const maxDrawable = capDrawUnits(options.healthMaxDrawable, capUnits);
  const uncappedSliderMax = Math.max(
    maxDrawable + 10,
    Math.ceil((maxDrawable * 1.25) / 10) * 10,
    options.amountUnits,
  );
  return {
    capUnits,
    maxDrawable,
    sliderMaxUnits: capDrawUnits(uncappedSliderMax, capUnits),
    presets: cappedDrawPresets(options.presets ?? DRAW_PRESET_UNITS, capUnits),
  };
}
