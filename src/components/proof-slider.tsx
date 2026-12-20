"use client";

import { useEffect, useRef, useState } from "react";

/**
 * ProofSlider — the draw control, shared by the landing proof gate and the
 * vault terminal.
 *
 * A native range input (keyboard, screen reader, 44px touch target) sits
 * transparent over a painted track: deep-green fill to the thumb, hatched
 * refusal zone past the proof bound, a flagged bound marker, tick ruler,
 * a following amount bubble, and a health gauge whose needle sweeps toward
 * the 125% floor as the draw grows. Crossing the bound shakes the track
 * once and turns thumb, fill edge and bubble red. Values snap to the
 * proof limit when dragged close, so landing exactly on the bound is easy.
 * Reduced motion settles everything static.
 */

export type ProofSliderProps = {
  value: number;
  max: number;
  step: number;
  /** Values above this are refused by proof. */
  proofLimit: number;
  onChange: (value: number) => void;
  ariaLabel: string;
  /** Bubble + screen-reader text, e.g. "48,000 sats = 4,800 units". */
  readout: string;
  /** Health after draw in percent; null hides the gauge needle value. */
  healthPct: number | null;
  /** Health floor in percent (125); null = unknown (not connected), shown as —. */
  healthFloorPct?: number | null;
  disabled?: boolean;
  /** Scale labels under the track. */
  minLabel: string;
  limitLabel: string;
  maxLabel: string;
};

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export function ProofSlider({
  value,
  max,
  step,
  proofLimit,
  onChange,
  ariaLabel,
  readout,
  healthPct,
  healthFloorPct = 125,
  disabled = false,
  minLabel,
  limitLabel,
  maxLabel,
}: ProofSliderProps) {
  const safeMax = Math.max(max, 1);
  const pct = clamp((value / safeMax) * 100, 0, 100);
  const limitPct = clamp((proofLimit / safeMax) * 100, 0, 100);
  const past = value > proofLimit;
  const [dragging, setDragging] = useState(false);
  const [shake, setShake] = useState(0);
  const wasPast = useRef(past);

  useEffect(() => {
    if (past && !wasPast.current) setShake((s) => s + 1);
    wasPast.current = past;
  }, [past]);

  const handle = (raw: number) => {
    // Snap to the proof bound within 1.5% of range: landing exactly on the
    // limit should feel like a detent, not a pixel hunt.
    const snapWindow = safeMax * 0.015;
    const next = Math.abs(raw - proofLimit) <= snapWindow && raw !== proofLimit ? proofLimit : raw;
    onChange(next);
  };

  // Health gauge: semicircle, needle angle maps 300%+ (far left, safe) to
  // 80% (far right, deep past floor). Floor tick at 125%.
  const gaugePct = healthPct === null ? 0 : clamp((300 - healthPct) / (300 - 80), 0, 1);
  const floorPct = healthFloorPct === null ? 0 : clamp((300 - healthFloorPct) / (300 - 80), 0, 1);
  const needleAngle = -90 + gaugePct * 180;
  const floorAngle = -90 + floorPct * 180;
  const arcLen = Math.PI * 34;

  return (
    <div className={`pslider${past && !disabled ? " past" : ""}${dragging ? " dragging" : ""}${disabled ? " opacity-50" : ""}`}>
      <div className="pslider-top">
        <div
          className="pslider-bubble"
          style={{ left: `${clamp(pct, 27, 73)}%` }}
          aria-hidden="true"
        >
          {readout}
        </div>
        <div className="pslider-gauge" aria-hidden="true">
          <svg viewBox="0 0 84 48" width="84" height="48">
            <path d="M8 44 A34 34 0 0 1 76 44" fill="none" stroke="var(--border)" strokeWidth="7" strokeLinecap="round" />
            <path
              d="M8 44 A34 34 0 0 1 76 44"
              fill="none"
              stroke={past ? "var(--bad)" : "var(--good)"}
              strokeWidth="7"
              strokeLinecap="round"
              strokeDasharray={`${arcLen * gaugePct} ${arcLen}`}
              className="pslider-gauge-arc"
            />
            {healthFloorPct !== null && (
              <g transform={`rotate(${floorAngle} 42 44)`}>
                <line x1="42" y1="6" x2="42" y2="14" stroke="var(--bad)" strokeWidth="2.5" />
              </g>
            )}
            <g style={{ transform: `rotate(${needleAngle}deg)`, transformOrigin: "42px 44px" }} className="pslider-needle">
              <line x1="42" y1="44" x2="42" y2="16" stroke="var(--text)" strokeWidth="2.5" strokeLinecap="round" />
            </g>
            <circle cx="42" cy="44" r="4" fill="var(--text)" />
          </svg>
          <div className="pslider-gauge-label">
            <b>{healthPct === null ? "—" : `${Math.round(healthPct)}%`}</b>
            <span>health · floor {healthFloorPct === null ? "—" : `${healthFloorPct}%`}</span>
          </div>
        </div>
      </div>

      <div key={shake} className={`pslider-trackwrap${shake > 0 && past ? " shake" : ""}`}>
        <div className="pslider-track" aria-hidden="true">
          <div className="pslider-redzone" style={{ left: `${limitPct}%` }} />
          <div className="pslider-fill" style={{ width: `${pct}%` }} />
          {Array.from({ length: 9 }, (_, i) => (
            <i key={i} className="pslider-tick" style={{ left: `${(i + 1) * 10}%` }} />
          ))}
          <div className="pslider-bound" style={{ left: `${limitPct}%` }}>
            <span className="pslider-bound-flag" style={{ transform: `translateX(${limitPct < 15 ? "0%" : limitPct > 85 ? "-100%" : "-50%"})` }}>MAX DRAWABLE</span>
          </div>
          <div className="pslider-thumb" style={{ left: `${pct}%` }}>
            <i />
            <i />
            <i />
          </div>
        </div>
        <input
          type="range"
          min={0}
          max={safeMax}
          step={step}
          value={clamp(value, 0, safeMax)}
          disabled={disabled}
          onChange={(e) => handle(Number(e.target.value))}
          onPointerDown={() => setDragging(true)}
          onPointerUp={() => setDragging(false)}
          onBlur={() => setDragging(false)}
          className="pslider-input"
          aria-label={ariaLabel}
          aria-valuetext={`${readout}${disabled ? ", disabled, connect a vault first" : past ? ", past max drawable, refused" : ", within max drawable"}`}
        />
      </div>

      <div className="pslider-scale" aria-hidden="true">
        <span>{minLabel}</span>
        <span className="pslider-scale-limit" style={{ left: `${clamp(limitPct, 36, 58)}%` }}>
          {limitLabel}
        </span>
        <span>{maxLabel}</span>
      </div>
    </div>
  );
}
