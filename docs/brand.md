# DrawBound brand — Ramp Editorial

Identity picked 2026-12-19 (sample I). Standard premium fintech: warm stone,
serif headlines, table discipline. Voice: editorial and plain-spoken.
**"The proof decides. We just show the maths."**

## Logo — Bound D (option 1, implemented)

A deep-green rounded square carrying a lime **D** whose bowl is closed by the
vertical **bound bar**. The limit is inside the letter: credit drawn up to the
bar, never past it.

- Construction: 28-unit grid. Tile radius 7. D stem at x=9.5, cap height 15
  (y 6.5–21.5), stroke 3, bowl radius 7.5. Bound bar 2.5 wide at x=17.75,
  y 9–19, lime at 55% so the D reads first and the bar second.
- Clearspace: half the tile width on every side. Nothing enters it.
- Minimum size: 16px (favicon). Below that, use the wordmark alone.
- Wordmark lockup: mark + "DrawBound" in Instrument Sans 700, tracking tight,
  gap = 0.35 × tile width, baseline centred on the tile.
- Mono: single-colour ink `#1a1d16` D and bar on transparent, or reversed
  stone `#f4f1ea` on ink. Never recolour the lime outside the tile.
- Do not stretch, rotate, outline, add shadows, or place on photography.

Two further marks were drawn inside this identity for selection (Proof Gate,
Ledger D); Bound D is implemented in header, footer, terminal, favicon, app
icon and social card, and can be swapped in one component
(`src/components/logo-mark.tsx`) plus `public/brand/` if another is picked.

Assets: `public/brand/logo.svg`, `logo-mark.svg`, `logo-256.png` (app icon),
`logo-mark-128.png`, `banner.svg` / `banner.png` (1200×630 social card).
`src/app/icon.svg` mirrors the mark. There are deliberately no
`src/app/opengraph-image.png` / `twitter-image.png` copies: `layout.tsx`
points both `openGraph.images` and `twitter.images` at
`/brand/banner.png` explicitly (duplicates removed 2026-12-20).

## Colour

| Token | Hex | Job |
| --- | --- | --- |
| Stone | `#f4f1ea` | Page background |
| Surface | `#fffdf8` | Cards |
| Ink | `#1a1d16` | Text |
| Deep green | `#0b3d2e` | Action, logo tile, headline emphasis |
| Acid lime | `#c6f24e` | Signal on green only (CTA text, mark) |
| Proven | `#067647` on `#e9f7d9` | Verified / within proof only |
| Refused | `#b42318` on `#fdecea` | Refusal only |

One accent for action, green only for proven, red only for refusal.
Everything else neutral. Colour never decorates near money.

## Type

- **Playfair Display** 600 (italic for the emphasis word) — headlines only.
- **Instrument Sans** — interface, buttons, amounts. Tabular numerals always.
- **JetBrains Mono** — proof data, hashes, addresses, tables. Nothing else.

Amounts always show sats and credit units together (1 unit = 10 sats).
Signet is labelled honestly wherever a balance appears: signet sats have no
monetary value.

## Motion

Chart line draws once, panels rise once, the proof-gate slider responds
instantly and the gate state flips with the drag. No idle loops near money.
`prefers-reduced-motion` gets the settled state immediately.
