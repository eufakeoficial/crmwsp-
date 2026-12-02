import type { Metadata } from "next";
import type { ReactNode } from "react";

// The acceptance token lives in the URL: never index it nor leak it through the Referer header.
// The chat link preview would otherwise carry the marketing title of the root layout.
const PREVIEW = "Revisa el presupuesto que te enviaron y acéptalo desde aquí.";

export const metadata: Metadata = {
  title: "Presupuesto",
  description: PREVIEW,
  robots: { index: false, follow: false },
  referrer: "no-referrer",
  openGraph: { title: "Presupuesto", description: PREVIEW },
  twitter: { card: "summary_large_image", title: "Presupuesto", description: PREVIEW },
};

export default function PublicQuoteLayout({ children }: { children: ReactNode }) {
  return children;
}
