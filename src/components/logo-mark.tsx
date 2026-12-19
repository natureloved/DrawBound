/**
 * DrawBound brand mark — the single source of truth for the logo.
 *
 * Ramp Editorial identity (option 1, "Bound D"): a deep-green rounded square
 * carrying a lime D whose bowl is closed by the vertical bound bar. The limit
 * is inside the letter — credit drawn up to the bar, never past it. The mark
 * is drawn on a 28-unit grid (see docs/brand.md for construction, clearspace
 * and minimum size) and stays legible at 16px favicon size because it is one
 * letterform and one bar, nothing else.
 */

export type LogoMarkProps = {
  /** Rendered size in px (both width and height). */
  size?: number;
  /** Kept for call-site compatibility; the mark needs no per-instance IDs. */
  uid?: string;
  className?: string;
  /** Set false to hide from screen readers (e.g. beside a text wordmark). */
  decorative?: boolean;
};

export function LogoMark({ size = 28, className, decorative = true }: LogoMarkProps) {
  return (
    <svg
      viewBox="0 0 28 28"
      width={size}
      height={size}
      className={className}
      role={decorative ? "presentation" : "img"}
      aria-hidden={decorative ? true : undefined}
      aria-label={decorative ? undefined : "DrawBound logo"}
      focusable="false"
      fill="none"
    >
      <rect width="28" height="28" rx="7" fill="#0b3d2e" />
      {/* D stem and bowl */}
      <path
        d="M9.5 21.5v-15h4.25a7.5 7.5 0 0 1 0 15H9.5Z"
        stroke="#c6f24e"
        strokeWidth="3"
        strokeLinejoin="round"
      />
      {/* The bound bar: the hard limit inside the letter */}
      <rect x="17.75" y="9" width="2.5" height="10" rx="1.25" fill="#c6f24e" opacity="0.55" />
    </svg>
  );
}
