"use client";

import Link from "next/link";
import { useState } from "react";
import { ProofSlider } from "@/components/proof-slider";

/**
 * Interactive proof gate — the hero product surface.
 *
 * An illustrative vault (100,000 sats collateral, 125% health floor, so the
 * proof limit is 80,000 sats) with a working draw slider. Dragging past the
 * limit flips health, pill, message and button to refusal live: the one
 * thing DrawBound does — refuse a draw the proof cannot cover — is playable
 * before a visitor ever connects a vault. Amounts always show sats and
 * credit units together (1 unit = 10 sats).
 *
 * This is an example, labelled as such; real positions live on /vault.
 */

const COLLATERAL_SATS = 100_000;
const PROOF_LIMIT_SATS = 80_000; // 100,000 / 1.25
const fmt = (n: number) => n.toLocaleString("en-US");

export function ProofGate() {
  const [sats, setSats] = useState(48_000);
  const ok = sats > 0 && sats <= PROOF_LIMIT_SATS;
  const health = sats === 0 ? null : Math.round((COLLATERAL_SATS / sats) * 100);

  return (
    <div className="gate-card" aria-label="Example DrawBound vault with a working proof gate">
      <div className="gate-head">
        <div className="gate-who">
          <span className="gate-avatar" aria-hidden="true">
            D
          </span>
          <div>
            <b>Example vault</b>
            <span>Taurus · Tachi signet · illustrative</span>
          </div>
        </div>
        <span className={`gate-pill${ok ? "" : " bad"}`}>{ok ? "Within max drawable" : "Past max drawable"}</span>
      </div>

      <div className="gate-label">Max drawable at 125% health</div>
      <div className="gate-big">
        {fmt(PROOF_LIMIT_SATS)} <small>sats</small>
      </div>
      <div className="gate-sub">
        Collateral locked {fmt(COLLATERAL_SATS)} sats · Debt 0 sats · 1 unit = 10 sats
      </div>

      <svg className="gate-chart" viewBox="0 0 520 110" preserveAspectRatio="none" aria-hidden="true">
        <path
          d="M0,88 C70,80 110,62 170,66 C230,70 260,44 330,48 C400,52 440,26 520,18 L520,110 L0,110 Z"
          fill="var(--accent)"
          opacity="0.08"
        />
        <path
          className="gate-chart-line"
          d="M0,88 C70,80 110,62 170,66 C230,70 260,44 330,48 C400,52 440,26 520,18"
        />
      </svg>

      <div className="gate-controls">
        <div className="gate-row">
          <span className="gate-label">Draw amount</span>
          <span className={`gate-pill${ok ? "" : " bad"}`}>{ok ? "Within max drawable" : "Refused"}</span>
        </div>
        <div className="gate-amt">
          {fmt(sats)} sats{" "}
          <span>
            = {fmt(sats / 10)} units
          </span>
        </div>
        <ProofSlider
          value={sats}
          max={COLLATERAL_SATS}
          step={1000}
          proofLimit={PROOF_LIMIT_SATS}
          onChange={setSats}
          ariaLabel="Draw amount in sats"
          readout={`${fmt(sats)} sats = ${fmt(sats / 10)} units`}
          healthPct={health}
          minLabel="0"
          limitLabel={`Max drawable at 125% health: ${fmt(PROOF_LIMIT_SATS)} sats`}
          maxLabel={fmt(COLLATERAL_SATS)}
        />
        <p className={`gate-msg${!ok && sats > 0 ? " bad" : ""}`} role="status">
          {sats === 0
            ? "Move the slider to draw against the collateral."
            : ok
              ? "Within max drawable. This amount passes the gate."
              : "Refused. Health would fall below the 125% floor."}
        </p>
        {ok ? (
          <Link href="/vault" className="btn-primary gate-cta">
            Draw {fmt(sats)} sats in the terminal
          </Link>
        ) : (
          <button type="button" className="btn-primary gate-cta" disabled>
            Draw refused by proof
          </button>
        )}
      </div>
    </div>
  );
}
