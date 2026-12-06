import type { Metadata, Viewport } from "next";
import Link from "next/link";
import Script from "next/script";
import RateBoard from "@/components/RateBoard";
import Sidebar from "@/components/Sidebar";
import StaffIdentityCapture from "@/components/StaffIdentityCapture";
import "./globals.css";

// Fonts load in the browser (not downloaded at build time — that broke Render builds)
const FONTS_URL =
  "https://fonts.googleapis.com/css2?family=Geist:wght@100..900&family=Geist+Mono:wght@100..900&family=Playfair+Display:wght@600;700&display=swap";

export const metadata: Metadata = {
  title: "Appachi Jewellery",
  description: "Quotation and billing system",
};

// viewportFit: "cover" lets the page draw under the status bar/notch (needed
// when embedded edge-to-edge in the Stocks app's Capacitor WebView) and is
// what makes env(safe-area-inset-top) resolve to a real value below, instead
// of just 0 — without it the header's safe-area padding would be a no-op.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className="h-full antialiased"
    >
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
        {/* eslint-disable-next-line @next/next/no-page-custom-font */}
        <link rel="stylesheet" href={FONTS_URL} />
      </head>
      <body className="min-h-full flex flex-col">
        <StaffIdentityCapture />
        {/* Desktop 30-minute idle sign-out (served by the Stocks app, outside basePath) */}
        <Script src="/idle.js" strategy="afterInteractive" />
        <header
          className="sticky top-0 z-40 flex items-center justify-between px-4 sm:px-6 pb-3 border-b"
          style={{
            background:
              "linear-gradient(to right, #2b2420, #3a2f26)",
            borderColor: "var(--primary)",
            // Extends the header's solid background up under the status bar
            // instead of app content merging with it, and keeps the actual
            // title/rate-board row pushed below the status bar/notch.
            paddingTop: "calc(env(safe-area-inset-top, 0px) + 0.75rem)",
          }}
        >
          <div className="flex items-center gap-4">
            <Link
              href="/"
              className="heading text-lg sm:text-xl font-semibold tracking-wide"
              style={{ color: "var(--primary)" }}
            >
              Appachi Jewellery
            </Link>
            {/* Plain <a> on purpose: basePath only prefixes <Link>, so this
                leaves /billing and goes back to the Home page. */}
            <a
              href="/home.html"
              className="text-xs font-semibold hover:underline"
              style={{ color: "#d8c9a8" }}
            >
              ← Back to Home
            </a>
          </div>
          <RateBoard />
        </header>
        <div className="flex flex-1">
          <Sidebar />
          <main className="flex-1 min-w-0">{children}</main>
        </div>
      </body>
    </html>
  );
}
