import type { Metadata, Viewport } from "next";
import Link from "next/link";
import { currentUser } from "@/lib/auth";
import { isAdminEmail } from "@/lib/admin";
import { logout } from "@/app/actions";
import { ThemeToggle } from "@/components/ThemeToggle";
import { SiteNav } from "@/components/SiteNav";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(process.env.SITE_URL || "http://localhost:3000"),
  title: {
    default: "Lidlr — Lidl EU price tracker (Parkside, Crivit, SilverCrest, Livarno…)",
    template: "%s",
  },
  description:
    "Track prices, new items and weekly in-store deals for Parkside, Esmara, Crivit, Cien, SilverCrest (Personal Care & Kitchen Tools), Livarno, Livery and Dentalux across every EU Lidl online shop — with EUR-converted prices, leaflet archive and product manuals.",
  keywords: [
    "lidl price tracker",
    "parkside price tracker",
    "lidl deals",
    "lidl leaflet archive",
    "crivit catalog",
    "silvercrest price history",
    "livarno",
    "lidl eu price comparison",
  ],
  openGraph: { siteName: "Lidlr", type: "website" },
  appleWebApp: { capable: true, title: "Lidlr", statusBarStyle: "default" },
  icons: {
    icon: [
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    apple: [{ url: "/icon-180.png", sizes: "180x180", type: "image/png" }],
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f0f4f9" },
    { media: "(prefers-color-scheme: dark)", color: "#101318" },
  ],
};

const THEME_SCRIPT = `(function(){try{var t=localStorage.getItem("lidlr_theme");if(t!=="light"&&t!=="dark"){t=window.matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light";}document.documentElement.dataset.theme=t;}catch(e){}})()`;

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const user = await currentUser();
  return (
    <html lang="en" data-theme="light">
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>
        <header className="site">
          <div className="container inner">
            <Link href="/" className="logo">
              LIDLR
            </Link>
            <SiteNav />
            <form className="header-search" action="/products" role="search">
              <input
                type="search"
                name="q"
                placeholder="Search products, brands, ERP…"
                aria-label="Search products"
                maxLength={120}
              />
              <button type="submit" aria-label="Search">
                <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
                  <path d="M11.7 10.3a6 6 0 1 0-1.4 1.4l3.5 3.5 1.4-1.4zM6.5 10.5a4 4 0 1 1 0-8 4 4 0 0 1 0 8" />
                </svg>
              </button>
            </form>
            <div className="spacer" />
            <ThemeToggle />
            {user ? (
              <div className="userbar">
                {/* For admins the email chip itself is the way into /admin —
                    no separate nav link, so the dashboard stays unlisted. */}
                {isAdminEmail(user.email) ? (
                  <Link className="userchip" href="/admin" title={`${user.email} — open admin dashboard`}>
                    {user.email}
                  </Link>
                ) : (
                  <span className="userchip" title={user.email}>
                    {user.email}
                  </span>
                )}
                <form action={logout}>
                  <button className="button ghost" type="submit">
                    Sign out
                  </button>
                </form>
              </div>
            ) : (
              <Link className="button" href="/login">
                Sign in
              </Link>
            )}
          </div>
        </header>
        <main className="container">
          {children}
        </main>
        <footer className="site container">
          <div className="footer-links">
            <Link href="/privacy">Privacy</Link>
            <span>·</span>
            <Link href="/cookies">Cookies</Link>
            <span>·</span>
            <Link href="/terms">Terms</Link>
          </div>
          <p>
            Lidlr is an independent tracker and is not affiliated with Lidl. Prices and availability come from
            Lidl’s public online shops, may be delayed and do not confirm availability on your local store’s
            shelves.
          </p>
        </footer>
      </body>
    </html>
  );
}
