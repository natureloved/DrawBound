import type { Metadata, Viewport } from "next";
import { Instrument_Sans, Playfair_Display, JetBrains_Mono } from "next/font/google";
import "./globals.css";

// Ramp Editorial identity: Playfair Display carries headlines, Instrument
// Sans carries the interface, JetBrains Mono is reserved for proof data,
// hashes and tabular figures. next/font self-hosts all three at build time.
const instrumentSans = Instrument_Sans({
  subsets: ["latin"],
  variable: "--font-ui",
  display: "swap",
});

const playfair = Playfair_Display({
  subsets: ["latin"],
  style: ["normal", "italic"],
  variable: "--font-serif",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-jbmono",
  display: "swap",
});

/**
 * Canonical origin for absolute metadata URLs (canonical links, og:url).
 *
 * This is the live deployment. Render serves this project from main on every
 * push as a single Docker web service, so it is the origin a shared link
 * should resolve to.
 */
const SITE_URL = "https://drawbound.onrender.com";

/**
 * The social banner.
 *
 * Pointed at the deployment's own copy of the asset rather than the
 * repository, because a link preview should resolve to the site being shared.
 * The asset is committed at public/brand/banner.png (1200x630), and the
 * Render Docker service serves public/ as static files, so
 * `$SITE_URL/brand/banner.png` is the canonical URL for it.
 * raw.githubusercontent.com is kept as the documented fallback only. Do not
 * point the tag back at the repo.
 */
const OG_IMAGE_URL = `${SITE_URL}/brand/banner.png`;

export const metadata: Metadata = {
  // Required so openGraph/twitter resolve relative URLs to absolute ones.
  // Without metadataBase Next warns and emits a relative path that most
  // crawlers and chat clients silently drop, which defeats the banner.
  metadataBase: new URL(SITE_URL),
  title: "DrawBound: BTC-backed dbSTRC credit on Tachi signet",
  description:
    "Self-custodial Bitcoin-backed digital credit on Tachi signet. Lock BTC in a TAURUS vault, issue dbSTRC credit units, accrue fixed-rate interest, repay, or follow the default and unilateral-exit path.",
  // Brand assets live in public/brand/. The banner is the Open Graph card.
  // 1200x630 is the canonical size every major chat app and crawler crops to.
  icons: {
    icon: [
      { url: "/brand/logo.svg", type: "image/svg+xml" },
      { url: "/brand/logo-mark-128.png", sizes: "128x128", type: "image/png" },
    ],
    apple: [{ url: "/brand/logo-256.png", sizes: "256x256" }],
  },
  openGraph: {
    type: "website",
    siteName: "DrawBound",
    url: SITE_URL,
    title: "DrawBound: BTC-backed dbSTRC credit on Tachi signet",
    description:
      "Self-custodial Bitcoin-backed digital credit on Tachi signet. Lock BTC in a TAURUS vault, issue dbSTRC credit units, accrue fixed-rate interest, repay, or follow the default and unilateral-exit path.",
    images: [
      {
        url: OG_IMAGE_URL,
        secureUrl: OG_IMAGE_URL,
        width: 1200,
        height: 630,
        alt: "DrawBound: BTC-backed dbSTRC credit on Tachi signet.",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "DrawBound: BTC-backed dbSTRC credit on Tachi signet",
    description:
      "Self-custodial Bitcoin-backed digital credit on Tachi signet. Lock BTC in a TAURUS vault, issue dbSTRC credit units, accrue fixed-rate interest, repay, or follow the default and unilateral-exit path.",
    images: [OG_IMAGE_URL],
  },
  appleWebApp: {
    capable: true,
    statusBarStyle: "default",
    title: "DrawBound",
  },
};

/**
 * Mobile-first viewport. `viewport-fit=cover` lets the page extend under the
 * notch/home-indicator so `env(safe-area-inset-*)` can pad it back; without it
 * iOS Safari renders a small white letterbox and content sits under the
 * Dynamic Island. `maximumScale` is deliberately NOT capped. Shrinking the
 * page to fit a wide metrics table is a legitimate accessibility gesture.
 */
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  // One value, no media query: DrawBound ships a single warm-stone palette,
  // so the UA chrome matches the page instead of flashing dark or white.
  themeColor: "#f4f1ea",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={`${instrumentSans.variable} ${playfair.variable} ${jetbrainsMono.variable}`}>
      <body>{children}</body>
    </html>
  );
}
