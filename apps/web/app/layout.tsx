import type { Metadata } from "next";
import { Caveat, Space_Grotesk } from "next/font/google";
import { ThemeProvider, THEME_INIT_SCRIPT } from "../components/ThemeProvider";
import { ThemeSwitcher } from "../components/ThemeSwitcher";
import { Toaster } from "../components/Toaster";
import { SseProvider } from "../lib/useSse";
import "./globals.css";

// Self-hosted at build time by next/font (satisfies the notebook skin's
// self-hosted Caveat requirement).
const caveat = Caveat({
  subsets: ["latin"],
  weight: "variable",
  variable: "--font-caveat",
  display: "swap",
});

// cyber skin's prose sans (geometric, techy) — see --font-prose in its
// token block
const grotesk = Space_Grotesk({
  subsets: ["latin"],
  weight: "variable",
  variable: "--font-grotesk",
  display: "swap",
});

export const metadata: Metadata = {
  title: "socrat",
  description: "Derive concepts Socratically — architect-built courses, judge-run derivations.",
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang="en"
      suppressHydrationWarning
      className={`${caveat.variable} ${grotesk.variable}`}
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body>
        <ThemeProvider>
          <Toaster>
            <SseProvider>
              <ThemeSwitcher />
              {/* the app's sole scroll container — see .scroll-root in
                  globals.css for why scrolling lives here, not on <body> */}
              <div className="scroll-root">
                <div className="sheet">{children}</div>
              </div>
            </SseProvider>
          </Toaster>
        </ThemeProvider>
      </body>
    </html>
  );
}
