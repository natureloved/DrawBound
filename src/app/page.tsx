"use client";

import { motion, useReducedMotion } from "motion/react";
import Link from "next/link";
import { SiteHeader } from "@/components/site-header";
import { LogoMark } from "@/components/logo-mark";
import { ScrollReveal } from "@/components/scroll-reveal";
import { Reveal, ScrollProgress, SPRING } from "@/components/motion";
import { ProofGate } from "@/components/proof-gate";

/**
 * Landing page.
 *
 * Structure: header (animated, mobile-aware) → editorial hero with the working proof gate → marquee → thesis / how / proof / architecture / CTA
 * → footer.
 *
 * The hero headline is choreographed rather than a single fade: the eyebrow
 * settles first, the headline rises line by line, then the sub-copy and CTAs.
 * On a phone the whole sequence is shorter (the marquee and headline sit above
 * the fold, so the animation must finish before the user scrolls).
 *
 * The hero card is a working proof gate: drag the draw slider past the
 * 80,000-sat limit and the refusal flips live.
 */

const MARQUEE_ITEMS = [
  "OP_FREEDOM Bounty #5",
  "dbSTRC BTC-backed credit",
  "Fixed APR and maturity",
  "Proof-of-reserves dashboard",
  "TAURUS 1008-block exit",
  "Tachi signet",
];

/** Hero headline, split so each line can rise in sequence. */
function Headline({ reduced }: { reduced: boolean | null }) {
  return (
    <h1 className="headline mb-6" style={{ fontSize: "clamp(2.625rem, 5.2vw, 4.25rem)" }}>
      <motion.span
        className="block"
        initial={reduced ? { opacity: 0 } : { opacity: 0, y: 28 }}
        animate={{ opacity: 1, y: 0 }}
        transition={reduced ? { duration: 0.3 } : { ...SPRING, delay: 0.08 }}
      >
        Bitcoin-backed credit,
      </motion.span>
      <motion.span
        className="block"
        initial={reduced ? { opacity: 0 } : { opacity: 0, y: 28 }}
        animate={{ opacity: 1, y: 0 }}
        transition={reduced ? { duration: 0.3, delay: 0.08 } : { ...SPRING, delay: 0.18 }}
      >
        issued as <em>dbSTRC</em>.
      </motion.span>
    </h1>
  );
}

export default function Home() {
  const reduced = useReducedMotion();

  return (
    <>
      <ScrollReveal />
      <ScrollProgress />

      <SiteHeader />

      <main>
      {/* HERO */}
      <section aria-label="DrawBound overview" className="relative pt-[calc(var(--safe-top)+6rem)] pb-14 sm:pt-28 lg:pt-32 lg:pb-20 overflow-hidden">
        <div className="max-w-7xl mx-auto relative z-10 px-4 sm:px-6 lg:px-10">
          <div className="grid lg:grid-cols-12 gap-10 lg:gap-8 items-start">
            {/* Left: Headline */}
            <div className="lg:col-span-7">
              <motion.div
                className="section-label mb-6 sm:mb-8 max-w-full whitespace-nowrap"
                initial={reduced ? { opacity: 0 } : { opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={reduced ? { duration: 0.25 } : { ...SPRING, delay: 0 }}
              >
                <span className="pulse-dot" />
                OP_FREEDOM Bounty #5 · STRC · signet prototype
              </motion.div>

              <Headline reduced={reduced} />

              <motion.p
                className="text-base lg:text-lg text-[var(--text-muted)] max-w-xl leading-relaxed mb-8 font-light"
                initial={reduced ? { opacity: 0 } : { opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                transition={reduced ? { duration: 0.3, delay: 0.1 } : { ...SPRING, delay: 0.3 }}
              >
                DrawBound is a self-custodial, BTC-backed digital credit showcase for Tachi OP_FREEDOM Bounty #5.
                Lock sats in a TAURUS vault, issue dbSTRC credit units, accrue a fixed APR to a fixed maturity, then
                repay in part or in full — or follow the default and 1008-block unilateral-exit path. dbSTRC is a
                ledger unit backed by locked BTC, not an on-chain token. The public terminal runs in fixture mode.
              </motion.p>

              <motion.div
                className="flex flex-wrap items-center gap-3 mb-8"
                initial={reduced ? { opacity: 0 } : { opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                transition={reduced ? { duration: 0.3, delay: 0.15 } : { ...SPRING, delay: 0.4 }}
              >
                <motion.div whileHover={reduced ? undefined : { scale: 1.02 }} whileTap={reduced ? undefined : { scale: 0.98 }} transition={SPRING}>
                  <Link
                    href="/vault"
                    className="btn-primary inline-flex items-center gap-2.5 px-6 py-3.5 rounded-lg text-base font-bold w-full sm:w-auto justify-center"
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M5 12h14M13 5l7 7-7 7" />
                    </svg>
                    Open your vault
                  </Link>
                </motion.div>
                <span className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] text-xs font-mono text-[var(--text-muted)]">
                  <span className="pulse-dot" />
                  Signet sats have no monetary value
                </span>
              </motion.div>

              {/* Stats */}
              <motion.div
                className="pt-5 border-t border-[var(--border-soft)]"
                initial={reduced ? { opacity: 0 } : { opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: 0.5, delay: 0.55 }}
              >
                <div className="flex flex-wrap items-center gap-x-4 sm:gap-x-6 gap-y-2 text-xs sm:text-sm font-mono text-[var(--text-muted)]">
                  <span className="flex items-center gap-1.5 whitespace-nowrap">
                    <span className="font-semibold text-sm sm:text-base text-[var(--text)]">125%</span>
                    <span>Health floor, covenant-checked</span>
                  </span>
                  <span className="text-[var(--border)] text-sm select-none">•</span>
                  <span className="flex items-center gap-1.5 whitespace-nowrap">
                    <span className="font-semibold text-sm sm:text-base text-[var(--text)]">8%</span>
                    <span>Default fixed APR, 90-day term</span>
                  </span>
                  <span className="text-[var(--border)] text-sm select-none">•</span>
                  <span className="flex items-center gap-1.5 whitespace-nowrap">
                    <span className="font-semibold text-sm sm:text-base text-[var(--text)]">Signet</span>
                    <span>Test network, fixture-first</span>
                  </span>
                </div>
              </motion.div>
            </div>

            {/* Right: working proof gate */}
            <Reveal delay={0.2} className="lg:col-span-5">
              <ProofGate />
            </Reveal>
          </div>
        </div>
      </section>

      {/* MARQUEE — duplicated once so the loop is seamless at any width. */}
      <section aria-label="Protocol statistics" className="border-y border-[var(--border-soft)] py-5 overflow-hidden bg-[var(--bg-2)]">
        <div className="marquee text-[var(--text-dim)] font-mono text-sm uppercase tracking-widest">
          {[0, 1].map((pass) =>
            MARQUEE_ITEMS.map((item) => (
              <span key={`${pass}-${item}`} className="flex items-center gap-3 px-3 shrink-0">
                {item} <span className="text-[var(--gold)]">/</span>
              </span>
            )),
          )}
        </div>
      </section>

      {/* CONTENT — thesis, how, proof, architecture, CTA, footer (unchanged) */}
      <section id="thesis" aria-labelledby="thesis-heading" className="relative py-14 sm:py-20 lg:py-24 px-4 sm:px-6 lg:px-10">
        <div className="max-w-5xl mx-auto">
          <div className="reveal section-label mb-8">01 / Thesis</div>
          <div className="grid lg:grid-cols-12 gap-10">
            <div className="lg:col-span-7 reveal">
              <h2 id="thesis-heading" className="headline text-[clamp(2rem,4vw,3.4rem)] mb-8">
                Credit without proof
                <br />
                is just <em>leverage</em> with a logo.
              </h2>
              <div className="space-y-5 text-[var(--text-muted)] text-lg leading-relaxed font-light">
                <p>
                  Every BTC credit product today is, at its core, a promise. Wrapped BTC promises 1:1 backing. Custodial
                  lenders promise reserves. Bridges promise redemption. None of these promises are verifiable in real
                  time, and when they break, they break catastrophically.
                </p>
                <p>
                  DrawBound takes a different position:{" "}
                  <span className="text-[var(--text)]">
                    credit issuance is gated by proof, not by operator discretion.
                  </span>{" "}
                  The covenant refuses any draw that outruns its attested collateral and health — today that attestation
                  is computed by this server from its vault read, and in strict mode by a signature from an allowlisted
                  oracle key.
                </p>
                <p>
                  That gate is code, not a policy document. What it does <em>not</em> do is enforce issuance inside
                  Bitcoin script: on-chain enforcement lives in the Taurus vault&apos;s own unilateral-exit path, not in this
                  app. See the <a href="#trust" className="underline">trust budget</a> for exactly what is and is not proven.
                </p>
              </div>
            </div>
            <div className="lg:col-span-5 reveal" style={{ transitionDelay: "0.1s" }}>
              <div className="card p-7">
                <div className="text-xs font-mono uppercase tracking-widest text-[var(--text-dim)] mb-5">
                  The core invariant
                </div>
                <div className="code-block p-5 mb-5" tabIndex={0}>
                  <div>
                    <span className="code-comment">{"// enforced at issuance, not at audit"}</span>
                  </div>
                  <div>
                    <span className="code-keyword">assert</span>(credit_drawn <span className="code-keyword">&lt;=</span>{" "}
                    proof_verified);
                  </div>
                  <div className="mt-2">
                    <span className="code-comment">{"// credit cannot outrun proof"}</span>
                  </div>
                  <div>
                    <span className="code-keyword">require</span>(proof.<span className="code-fn">fresh</span>(){" "}
                    <span className="code-keyword">&amp;&amp;</span> proof.<span className="code-fn">bound</span>());
                  </div>
                </div>
                <div className="space-y-3 text-sm">
                  <div className="flex items-center gap-3">
                    <div className="w-1.5 h-1.5 rounded-full bg-[var(--proof)]" />
                    <span className="text-[var(--text-muted)]">Issuance halts if proof is stale</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <div className="w-1.5 h-1.5 rounded-full bg-[var(--proof)]" />
                    <span className="text-[var(--text-muted)]">No credit ahead of attestation</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <div className="w-1.5 h-1.5 rounded-full bg-[var(--proof)]" />
                    <span className="text-[var(--text-muted)]">Collateral is not re-pledged by this app</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* HOW IT WORKS */}
      <section id="how" aria-labelledby="how-heading" className="section-ash relative py-14 sm:py-20 lg:py-24 px-4 sm:px-6 lg:px-10">
        <div className="max-w-7xl mx-auto">
          <div className="max-w-3xl mb-16">
            <div className="reveal section-label mb-6">02 / Mechanism</div>
            <h2 id="how-heading" className="reveal headline text-[clamp(2rem,4vw,3.4rem)] mb-6">
              Four movements.
              <br />
              One <em>bound</em> curve.
            </h2>
            <p className="reveal text-[var(--text-muted)] text-lg font-light max-w-xl">
              The lifecycle of a DrawBound position. Each step is deterministic; each transition is provable.
            </p>
          </div>

          <div className="grid md:grid-cols-2 lg:grid-cols-4 gap-5">
            {/* Step 1 */}
            <div className="reveal card p-7 relative">
              <div className="flex items-center justify-between mb-6">
                <div className="feat-icon">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="3" y="3" width="18" height="18" rx="2" />
                    <path d="M7 7h10v10H7z" />
                    <circle cx="12" cy="12" r="2" />
                  </svg>
                </div>
                <span className="font-mono text-xs text-[var(--text-dim)]">01</span>
              </div>
              <h3 className="font-display text-xl font-medium mb-2">Deposit BTC</h3>
              <p className="text-sm text-[var(--text-muted)] leading-relaxed">
                Lock native BTC in a TAURUS vault (signet in this prototype). The collateral is not wrapped or bridged
                by DrawBound.
              </p>
            </div>

            {/* Step 2 */}
            <div className="reveal card p-7 relative" style={{ transitionDelay: "0.08s" }}>
              <div className="flex items-center justify-between mb-6">
                <div className="feat-icon">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 2L4 6v6c0 5 3.5 9 8 10 4.5-1 8-5 8-10V6l-8-4z" />
                    <path d="M9 12l2 2 4-4" />
                  </svg>
                </div>
                <span className="font-mono text-xs text-[var(--text-dim)]">02</span>
              </div>
              <h3 className="font-display text-xl font-medium mb-2">Prove</h3>
              <p className="text-sm text-[var(--text-muted)] leading-relaxed">
                A loan-health proof is derived from the vault read at connect and at each transition — signed by an
                allowlisted oracle key in strict mode, server-derived (and labelled as such) otherwise.
              </p>
            </div>

            {/* Step 3 */}
            <div className="reveal card p-7 relative" style={{ transitionDelay: "0.16s" }}>
              <div className="flex items-center justify-between mb-6">
                <div className="feat-icon">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 12h4l3-8 4 16 3-8h4" />
                  </svg>
                </div>
                <span className="font-mono text-xs text-[var(--text-dim)]">03</span>
              </div>
              <h3 className="font-display text-xl font-medium mb-2">Issue dbSTRC</h3>
              <p className="text-sm text-[var(--text-muted)] leading-relaxed">
                Draws issue dbSTRC credit units against locked sats, up to the max drawable at the health floor, with a
                fixed APR and maturity chosen at first issuance.
              </p>
            </div>

            {/* Step 4 */}
            <div className="reveal card p-7 relative" style={{ transitionDelay: "0.24s" }}>
              <div className="flex items-center justify-between mb-6">
                <div className="feat-icon">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M3 12a9 9 0 1 0 9-9" />
                    <path d="M3 4v5h5" />
                  </svg>
                </div>
                <span className="font-mono text-xs text-[var(--text-dim)]">04</span>
              </div>
              <h3 className="font-display text-xl font-medium mb-2">Repay or recourse</h3>
              <p className="text-sm text-[var(--text-muted)] leading-relaxed">
                Interest accrues deterministically. Repay in part or in full, then unlock. Past maturity or below the
                liquidation health threshold, the position defaults and the TAURUS 1008-block CSV exit window is shown.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* PROOF MECHANISM */}
      <section id="proof" aria-labelledby="proof-heading" className="relative py-14 sm:py-20 lg:py-24 px-4 sm:px-6 lg:px-10">
        <div className="max-w-7xl mx-auto">
          <div className="grid lg:grid-cols-12 gap-12 lg:gap-16 items-start">
            {/* Left: Explanation. min-w-0 lets the column shrink below its
                content's intrinsic width instead of forcing the grid wide. */}
            <div className="lg:col-span-6 min-w-0">
              <div className="reveal section-label mb-6">03 / The bound</div>
              <h2 id="proof-heading" className="reveal headline text-[clamp(2rem,4vw,3.4rem)] mb-8">
                The proof is the <em>limit.</em>
                <br />
                Not the audit.
              </h2>
              <div className="reveal space-y-5 text-[var(--text-muted)] text-lg leading-relaxed font-light mb-10">
                <p>
                  Traditional credit systems audit after the fact: a lender says &quot;trust me, I have the reserves,&quot; and a
                  quarterly attestation attempts to verify the claim after the credit has already been issued.
                </p>
                <p>
                  DrawBound inverts the order. The proof is generated <span className="text-[var(--text)]">before</span> the
                  credit is drawn, and the draw gate refuses to exceed it — no draw is approved while the covenant is
                  frozen, stale, over-limit, or under-collateralized. There is no after-the-fact reconciliation, because
                  the gate runs on every issuance.
                </p>
                <p>
                  Be precise about the boundary: the gate is a check on this server (or on a signature from an allowlisted
                  oracle). The on-chain consequence of a refusal is that the corresponding credit transition is never
                  signed. The strongest on-chain guarantee is the Taurus vault&apos;s own unilateral-exit path, which
                  DrawBound does not replace.
                </p>
              </div>

              <div className="reveal grid grid-cols-2 gap-4">
                <div className="card p-5">
                  <div className="text-xs font-mono uppercase tracking-widest text-[var(--text-dim)] mb-2">Traditional</div>
                  <div className="flex items-center gap-2 text-sm text-[var(--text-muted)] mb-1">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#b42318" strokeWidth="2.5" strokeLinecap="round">
                      <path d="M18 6L6 18M6 6l12 12" />
                    </svg>
                    Credit issued on promise
                  </div>
                  <div className="flex items-center gap-2 text-sm text-[var(--text-muted)] mb-1">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#b42318" strokeWidth="2.5" strokeLinecap="round">
                      <path d="M18 6L6 18M6 6l12 12" />
                    </svg>
                    Reconciliation post-hoc
                  </div>
                  <div className="flex items-center gap-2 text-sm text-[var(--text-muted)]">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#b42318" strokeWidth="2.5" strokeLinecap="round">
                      <path d="M18 6L6 18M6 6l12 12" />
                    </svg>
                    Failure mode: insolvency
                  </div>
                </div>
                <div className="card p-5" style={{ borderColor: "rgba(6, 118, 71, 0.25)" }}>
                  <div className="text-xs font-mono uppercase tracking-widest text-[var(--proof)] mb-2">DrawBound</div>
                  <div className="flex items-center gap-2 text-sm text-[var(--text-muted)] mb-1">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#067647" strokeWidth="2.5" strokeLinecap="round">
                      <path d="M20 6L9 17l-5-5" />
                    </svg>
                    Credit issued on proof
                  </div>
                  <div className="flex items-center gap-2 text-sm text-[var(--text-muted)] mb-1">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#067647" strokeWidth="2.5" strokeLinecap="round">
                      <path d="M20 6L9 17l-5-5" />
                    </svg>
                    Bound enforced a priori
                  </div>
                  <div className="flex items-center gap-2 text-sm text-[var(--text-muted)]">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#067647" strokeWidth="2.5" strokeLinecap="round">
                      <path d="M20 6L9 17l-5-5" />
                    </svg>
                    Failure mode: issuance halt
                  </div>
                </div>
              </div>
            </div>

            {/* Right: Detailed code/diagram. min-w-0 + the code block's own
                overflow-x keeps the <pre> from widening the whole grid. */}
            <div className="lg:col-span-6 reveal min-w-0" style={{ transitionDelay: "0.1s" }}>
              <div className="card p-7">
                <div className="flex items-center justify-between mb-5">
                  <div className="text-xs font-mono uppercase tracking-widest text-[var(--text-dim)]">
                    covenant.ts · draw gate logic
                  </div>
                  <div className="flex gap-1.5">
                    <div className="w-2.5 h-2.5 rounded-full bg-[#b42318]" />
                    <div className="w-2.5 h-2.5 rounded-full bg-[var(--gold)]" />
                    <div className="w-2.5 h-2.5 rounded-full bg-[var(--proof)]" />
                  </div>
                </div>
                <div className="code-block p-4 sm:p-5 overflow-x-auto" tabIndex={0} aria-label="Covenant draw gate logic, simplified TypeScript sketch">
                  <pre style={{ margin: 0, whiteSpace: "pre" }}>
                    <span className="code-comment">{"// Simplified sketch of covenant.ts"}</span>
                    {"\n"}
                    <span className="code-keyword">function</span> <span className="code-fn">maxDrawUnits</span>(position) {"{"}
                    {"\n"}  <span className="code-comment">{"// health cap at the 125% floor"}</span>
                    {"\n"}  <span className="code-keyword">const</span> healthCap = Math.<span className="code-fn">floor</span>(
                    {"\n"}    (position.collateralSats * <span className="code-number">10000</span>) /
                    {"\n"}      (position.minHealthBps * satsPerUnit),
                    {"\n"}  );
                    {"\n"}  <span className="code-keyword">const</span> ceiling = Math.<span className="code-fn">min</span>(
                    {"\n"}    position.creditLimitUnits, healthCap);
                    {"\n"}  <span className="code-keyword">return</span> Math.<span className="code-fn">max</span>(<span className="code-number">0</span>, ceiling - position.debtUnits);
                    {"\n"}
                    {"}"}
                    {"\n"}
                    {"\n"}
                    <span className="code-comment">{"// a draw above maxDrawUnits is refused (DENY),"}</span>
                    {"\n"}
                    <span className="code-comment">{"// and a stale or unverified proof refuses too."}</span>
                  </pre>
                </div>
                <p className="mt-3 text-xs font-mono text-[var(--text-dim)]">
                  Simplified TypeScript sketch — the enforced gate is evaluateDraw/maxDrawUnits in
                  src/lib/domain/covenant.ts. There is no deployed Solidity contract.
                </p>
                <div className="mt-5 pt-5 border-t border-[var(--border-soft)] grid grid-cols-3 gap-2 sm:gap-4 text-center">
                  <div>
                    <div className="font-mono text-xs text-[var(--text-dim)] uppercase tracking-wider mb-1">Proof TTL</div>
                    <div className="font-display text-base sm:text-lg whitespace-nowrap text-[var(--gold)]">≤5 min</div>
                  </div>
                  <div>
                    <div className="font-mono text-xs text-[var(--text-dim)] uppercase tracking-wider mb-1">Network</div>
                    <div className="font-display text-base sm:text-lg whitespace-nowrap text-[var(--proof)]">Signet</div>
                  </div>
                  <div>
                    <div className="font-mono text-xs text-[var(--text-dim)] uppercase tracking-wider mb-1">Mode</div>
                    <div className="font-display text-base sm:text-lg whitespace-nowrap text-[var(--cool)]">Fixture-first</div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* PROPERTIES */}
      <section aria-labelledby="properties-heading" className="section-ash relative py-14 sm:py-20 lg:py-24 px-4 sm:px-6 lg:px-10">
        <div className="max-w-7xl mx-auto">
          <div className="max-w-3xl mb-16">
            <div className="reveal section-label mb-6">04 / Properties</div>
            <h2 id="properties-heading" className="reveal headline text-[clamp(2rem,4vw,3.4rem)] mb-6">
              What you get when
              <br />
              proof is the <em>structure</em>.
            </h2>
          </div>

          <div className="grid md:grid-cols-2 lg:grid-cols-3 gap-5">
            <div className="reveal card p-8">
              <div className="feat-icon mb-5">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="10" />
                  <path d="M15 9.5C15 8 13.5 7 12 7s-3 1-3 2.5" />
                  <path d="M8 14c1 1.5 2.5 2 4 2s3-.5 4-2" />
                </svg>
              </div>
              <h3 className="font-display text-xl font-medium mb-3">Native BTC</h3>
              <p className="text-sm text-[var(--text-muted)] leading-relaxed">
                Collateral stays on Bitcoin mainchain. No wBTC, no tBTC, no synthetic representation. Your sats never leave
                L1.
              </p>
            </div>

            <div className="reveal card p-8" style={{ transitionDelay: "0.05s" }}>
              <div className="feat-icon mb-5">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
                  <path d="M12 8v4M10 10h4" />
                </svg>
              </div>
              <h3 className="font-display text-xl font-medium mb-3">Proof-bounded</h3>
              <p className="text-sm text-[var(--text-muted)] leading-relaxed">
                The credit ceiling is a function of collateral, debt and the health floor. Draws beyond the max
                drawable are refused by the covenant gate — a server-side check, not Bitcoin-script enforcement.
              </p>
            </div>

            <div className="reveal card p-8" style={{ transitionDelay: "0.1s" }}>
              <div className="feat-icon mb-5">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="4" y="4" width="16" height="16" rx="2" />
                  <path d="M9 9h6v6H9z" />
                </svg>
              </div>
              <h3 className="font-display text-xl font-medium mb-3">Non-custodial</h3>
              <p className="text-sm text-[var(--text-muted)] leading-relaxed">
                No custodian holds your keys or your BTC: the browser generates an ephemeral signing key that never leaves
                the device, and the vault&apos;s own script controls access. Note that in live mode a credit transition still
                requires a transaction this server broadcasts, signed by the operator.
              </p>
            </div>

            <div className="reveal card p-8" style={{ transitionDelay: "0.15s" }}>
              <div className="feat-icon mb-5">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="12" cy="12" r="10" />
                  <path d="M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20" />
                </svg>
              </div>
              <h3 className="font-display text-xl font-medium mb-3">Freshness-bounded proofs</h3>
              <p className="text-sm text-[var(--text-muted)] leading-relaxed">
                Proofs are refreshed at connect and on demand, carry a short expiry, and a stale proof refuses the
                draw. They are not a continuous on-chain feed.
              </p>
            </div>

            <div className="reveal card p-8" style={{ transitionDelay: "0.2s" }}>
              <div className="feat-icon mb-5">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M4 7V5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v2M9 21h6M12 17v4M4 7h16v6a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4V7z" />
                </svg>
              </div>
              <h3 className="font-display text-xl font-medium mb-3">Non-rehypothecatable</h3>
              <p className="text-sm text-[var(--text-muted)] leading-relaxed">
                This app does not lend, re-pledge or re-use your collateral. What the vault script itself permits is
                the Taurus vault&apos;s guarantee, not DrawBound&apos;s.
              </p>
            </div>

            <div className="reveal card p-8" style={{ transitionDelay: "0.25s" }}>
              <div className="feat-icon mb-5">
                <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 2v20M2 12h20M5 5l14 14M19 5L5 19" />
                </svg>
              </div>
              <h3 className="font-display text-xl font-medium mb-3">Censorship-resistant</h3>
              <p className="text-sm text-[var(--text-muted)] leading-relaxed">
                Collateral lives in a Taurus vault on Bitcoin; settlement and the unilateral exit are Bitcoin
                transactions. This app is one client for that path — it is not itself a settlement layer, and a live write
                is broadcast by the operator&apos;s node.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* ARCHITECTURE */}
      <section id="architecture" aria-labelledby="architecture-heading" className="relative py-14 sm:py-20 lg:py-24 px-4 sm:px-6 lg:px-10 scroll-mt-20">
        <div className="max-w-7xl mx-auto">
          <div className="max-w-3xl mb-12">
            <div className="reveal section-label mb-6">05 / Architecture</div>
            <h2 id="architecture-heading" className="reveal headline text-[clamp(2rem,4vw,3.4rem)] mb-6">
              Three layers.
              <br />
              One <em>source of truth</em>.
            </h2>
            <p className="reveal text-[var(--text-muted)] text-lg font-light max-w-xl">
              DrawBound is split across Bitcoin L1, an attestation layer, and an execution layer. Each has a narrow job;
              none can overstep the others.
            </p>
          </div>

          <div className="reveal relative">
            <div className="card p-6 sm:p-8 lg:p-10">
              <div className="flex flex-col lg:flex-row items-center justify-between gap-4 lg:gap-6">
                {/* L1 */}
                <div className="arch-node w-full lg:flex-1 text-center lg:text-left">
                  <div className="flex items-center gap-3 mb-4 justify-center lg:justify-start">
                    <div className="w-8 h-8 rounded-lg bg-[rgba(11,61,46,0.1)] border border-[rgba(11,61,46,0.2)] flex items-center justify-center">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#0b3d2e" strokeWidth="2">
                        <circle cx="12" cy="12" r="10" />
                        <path d="M9 8h6M9 12h6M9 16h4" />
                      </svg>
                    </div>
                    <div className="font-mono text-xs uppercase tracking-widest text-[var(--gold)]">Layer 1</div>
                  </div>
                  <h3 className="font-display text-2xl font-medium mb-3">Bitcoin</h3>
                  <p className="text-sm text-[var(--text-muted)] mb-5 leading-relaxed">
                    Collateral vaults live here. Native BTC is locked in non-custodial script; settlement finality is
                    Bitcoin&apos;s finality.
                  </p>
                  <div className="flex flex-wrap gap-2 justify-center lg:justify-start">
                    <span className="text-[11px] font-mono px-2 py-1 rounded bg-[var(--surface-2)] text-[var(--text-dim)] border border-[var(--border-soft)]">
                      VAULT
                    </span>
                    <span className="text-[11px] font-mono px-2 py-1 rounded bg-[var(--surface-2)] text-[var(--text-dim)] border border-[var(--border-soft)]">
                      SETTLE
                    </span>
                  </div>
                </div>

                {/* Arrow 1 */}
                <div className="hidden lg:flex flex-col items-center justify-center px-2">
                  <span className="text-[11px] font-mono text-[var(--proof)] mb-1">prove</span>
                  <svg width="36" height="14" viewBox="0 0 36 14" fill="none">
                    <path d="M0 7H32M26 1L32 7L26 13" stroke="#067647" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </div>
                <div className="lg:hidden flex justify-center py-1">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#067647" strokeWidth="2">
                    <path d="M12 5v14M5 12l7 7 7-7" />
                  </svg>
                </div>

                {/* Attestation */}
                <div className="arch-node w-full lg:flex-1 text-center lg:text-left">
                  <div className="flex items-center gap-3 mb-4 justify-center lg:justify-start">
                    <div className="w-8 h-8 rounded-lg bg-[rgba(6,118,71,0.1)] border border-[rgba(6,118,71,0.2)] flex items-center justify-center">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#067647" strokeWidth="2">
                        <path d="M12 2L4 6v6c0 5 3.5 9 8 10 4.5-1 8-5 8-10V6l-8-4z" />
                      </svg>
                    </div>
                    <div className="font-mono text-xs uppercase tracking-widest text-[var(--proof)]">Attestation</div>
                  </div>
                  <h3 className="font-display text-2xl font-medium mb-3">Proof layer</h3>
                  <p className="text-sm text-[var(--text-muted)] mb-5 leading-relaxed">
                    Derives loan-health proofs from vault reads (oracle-signed in strict mode). The bound is computed
                    here; the execution layer consumes it.
                  </p>
                  <div className="flex flex-wrap gap-2 justify-center lg:justify-start">
                    <span className="text-[11px] font-mono px-2 py-1 rounded bg-[var(--surface-2)] text-[var(--text-dim)] border border-[var(--border-soft)]">
                      ATTEST
                    </span>
                    <span className="text-[11px] font-mono px-2 py-1 rounded bg-[var(--surface-2)] text-[var(--text-dim)] border border-[var(--border-soft)]">
                      BOUND
                    </span>
                  </div>
                </div>

                {/* Arrow 2 */}
                <div className="hidden lg:flex flex-col items-center justify-center px-2">
                  <span className="text-[11px] font-mono text-[var(--cool)] mb-1">bound</span>
                  <svg width="36" height="14" viewBox="0 0 36 14" fill="none">
                    <path d="M0 7H32M26 1L32 7L26 13" stroke="#0b3d2e" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </div>
                <div className="lg:hidden flex justify-center py-1">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#0b3d2e" strokeWidth="2">
                    <path d="M12 5v14M5 12l7 7 7-7" />
                  </svg>
                </div>

                {/* Execution */}
                <div className="arch-node w-full lg:flex-1 text-center lg:text-left">
                  <div className="flex items-center gap-3 mb-4 justify-center lg:justify-start">
                    <div className="w-8 h-8 rounded-lg bg-[rgba(107,158,255,0.1)] border border-[rgba(107,158,255,0.2)] flex items-center justify-center">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#0b3d2e" strokeWidth="2">
                        <path d="M3 12h4l3-8 4 16 3-8h4" />
                      </svg>
                    </div>
                    <div className="font-mono text-xs uppercase tracking-widest text-[var(--cool)]">Execution</div>
                  </div>
                  <h3 className="font-display text-2xl font-medium mb-3">Credit layer</h3>
                  <p className="text-sm text-[var(--text-muted)] mb-5 leading-relaxed">
                    Issues and tracks credit positions. Draws are accepted only up to the bound supplied by the proof layer,
                    never beyond.
                  </p>
                  <div className="flex flex-wrap gap-2 justify-center lg:justify-start">
                    <span className="text-[11px] font-mono px-2 py-1 rounded bg-[var(--surface-2)] text-[var(--text-dim)] border border-[var(--border-soft)]">
                      DRAW
                    </span>
                    <span className="text-[11px] font-mono px-2 py-1 rounded bg-[var(--surface-2)] text-[var(--text-dim)] border border-[var(--border-soft)]">
                      REPAY
                    </span>
                  </div>
                </div>
              </div>

              {/* Loop back indicator */}
              <div className="mt-8 pt-6 border-t border-[var(--border-soft)] flex items-center justify-center gap-3 text-xs font-mono text-[var(--text-dim)] uppercase tracking-widest">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M3 12a9 9 0 1 0 9-9M3 4v5h5" />
                </svg>
                Settlement reconciles back to L1: closing the loop
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* CTA */}
      <section id="cta" aria-labelledby="cta-heading" className="relative py-14 sm:py-20 lg:py-24 px-4 sm:px-6 lg:px-10 overflow-hidden scroll-mt-20">
        <div
          className="ambient-glow"
          style={{
            width: "700px",
            height: "700px",
            background: "rgba(11, 61, 46, 0.06)",
            top: "50%",
            left: "50%",
            transform: "translate(-50%, -50%)",
          }}
        />
        <div className="max-w-4xl mx-auto text-center relative z-10">
          <div className="reveal section-label justify-center mb-8" style={{ display: "inline-flex" }}>
            06 / Get involved
          </div>
          <h2 id="cta-heading" className="reveal headline text-[clamp(2.2rem,5vw,4rem)] mb-7">
            Issue dbSTRC credit that
            <br />
            cannot outrun its <em>BTC backing</em>.
          </h2>
          <p className="reveal text-[var(--text-muted)] text-lg lg:text-xl font-light max-w-2xl mx-auto mb-10 leading-relaxed">
            DrawBound is open-source and in active development. Read the spec, audit the mechanism, or open the
            fixture terminal.
          </p>

          <div className="reveal flex flex-wrap items-center justify-center gap-4">
            <Link
              href="/vault"
              className="btn-primary inline-flex items-center gap-2.5 px-7 py-3.5 rounded-lg text-sm font-semibold"
            >
              Open Vault Terminal (fixture)
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5 12h14M13 5l7 7-7 7" />
              </svg>
            </Link>
            <a
              href="https://github.com/natureloved/DrawBound"
              target="_blank"
              rel="noopener noreferrer"
              className="btn-ghost inline-flex items-center gap-2.5 px-7 py-3.5 rounded-lg text-sm font-medium"
            >
              Explore the repository
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M7 17L17 7M7 7h10v10" />
              </svg>
            </a>
          </div>
        </div>
      </section>
      </main>

      {/* FOOTER */}
      <footer className="border-t border-[var(--border-soft)] py-12 px-4 sm:px-6 lg:px-10 bg-[var(--bg-2)]">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row justify-between items-center gap-6">
          <div className="flex flex-wrap items-center gap-3 text-center sm:text-left justify-center sm:justify-start">
            <Link href="/" className="flex items-center gap-2.5 min-h-[44px]">
              <LogoMark size={24} uid="Footer" />
              <span className="text-base font-bold tracking-tight">DrawBound</span>
            </Link>
            <span className="hidden sm:inline text-[var(--border)]">•</span>
            <p className="text-xs text-[var(--text-muted)]">
              Credit with a hard limit, proven before it moves. Native BTC credit on Tachi signet — signet sats have no monetary value.
            </p>
          </div>
          <div className="text-xs text-[var(--text-dim)] font-mono text-center sm:text-right">
            © 2026 DrawBound · MIT License · Not financial advice
          </div>
        </div>
      </footer>    </>
  );
}

