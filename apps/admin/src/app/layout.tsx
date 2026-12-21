import type { Metadata, Viewport } from "next";
import { Geist_Mono, Instrument_Sans } from "next/font/google";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { sidebarPrePaintScript, themePrePaintScript } from "@archwayai/ui/persistence";
import { PRODUCT_LOCKUP } from "../components/brand-mark.tsx";
import "./globals.css";

// @archwayai/ui reads these variables; next/font serves the files from this origin, so the CSP needs no font source.
const sans = Instrument_Sans({ subsets: ["latin"], variable: "--font-instrument-sans" });
const mono = Geist_Mono({ subsets: ["latin"], variable: "--font-geist-mono" });

export const metadata: Metadata = {
  title: { default: PRODUCT_LOCKUP, template: `%s · ${PRODUCT_LOCKUP}` },
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  colorScheme: "light dark",
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html
      lang="en"
      className={`${sans.variable} ${mono.variable}`}
      data-ds-theme="archway"
      data-ds-surface="app"
      data-ds-mode="light"
      suppressHydrationWarning
    >
      <head>
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: sidebarPrePaintScript }} />
        <script nonce={nonce} dangerouslySetInnerHTML={{ __html: themePrePaintScript }} />
      </head>
      <body>{children}</body>
    </html>
  );
}
